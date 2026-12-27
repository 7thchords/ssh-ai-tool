import { useEffect, useState, useRef, useCallback, useLayoutEffect, useMemo } from 'react';
import { api } from '../../api';
import type { Theme } from '../../theme';
import type { Machine } from '../../types';
import { machineLabel } from '../../machineLabel';
import { MachinePicker } from '../../components/MachinePicker';
import { Modal } from '../../components/Modal';
import { Editor, newBook, importFiles } from './Editor';
import { RunDialog, JobDialog } from './Dialogs';
import {
  endpoint,
  encode,
  duration,
  modes,
  states,
  request,
  type Book,
  type Project,
  type Overview,
  type Job,
} from './model';
import { filterColumns, filterJobs, FilterHeading, type JobFilters } from './JobFilters';
import './ansible.css';

interface TargetList {
  anchor: HTMLButtonElement;
  jobId: string;
  field: 'name' | 'host';
}

export default function AnsiblePage({ theme, manage }: { theme: Theme; manage: () => void }) {
  const [data, setData] = useState<Overview>();
  const [machines, setMachines] = useState<Machine[]>([]);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [drafts, setDrafts] = useState<{ id: string; name: string; entry: string }[]>([]);
  const [bookQuery, setBookQuery] = useState('');
  const [editing, setEditing] = useState<Project>();
  const [snapshot, setSnapshot] = useState<Project>();
  const [selecting, setSelecting] = useState(false);
  const [chosen, setChosen] = useState<Machine[]>([]);
  const [selectBook, setSelectBook] = useState(false);
  const [repeat, setRepeat] = useState<Job>();
  const [detail, setDetail] = useState('');
  const [targetList, setTargetList] = useState<TargetList>();
  const listRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  const [remotePath, setRemotePath] = useState('');
  const [importing, setImporting] = useState(false);
  const [loading, setLoading] = useState(false);
  const [filters, setFilters] = useState<JobFilters>({});
  const hasFilters = Object.keys(filters).length > 0;
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const books = data?.books ?? [];
  const jobs = data?.jobs ?? [];
  const active = jobs.some((j) => !j.ended);
  const refresh = useCallback(async () => {
    try {
      const result = await request<Overview>('/overview');
      setData(result);
    } catch (err) {
      setError(String(err));
    }
  }, []);
  useEffect(() => {
    void refresh();
    api<Machine[]>('/api/machines')
      .then(setMachines)
      .catch((e) => setError(String(e)));
  }, [refresh]);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(refresh, 2000);
    return () => clearInterval(timer);
  }, [active, refresh]);

  useEffect(() => {
    if (!libraryOpen || editing) return;
    const abort = new AbortController();
    api<typeof drafts>(endpoint + '/assistant/drafts', { signal: abort.signal })
      .then(setDrafts)
      .catch((err) => {
        if (!abort.signal.aborted) setError(String(err));
      });
    return () => abort.abort();
  }, [libraryOpen, editing]);

  async function resume(id: string) {
    try {
      const { draft } = await request<{ draft: { entry: string; source: string; name: string } }>(
        '/assistant/' + id,
      );
      if (!draft) throw Error('未找到该对话');
      setEditing({
        draftId: id,
        name: draft.name,
        entry: draft.entry,
        files: { [draft.entry]: encode(new TextEncoder().encode(draft.source)) },
      });
    } catch (err) {
      setError(String(err));
    }
  }

  async function discard(id: string) {
    if (!window.confirm('删除这份未保存的 AI 对话？')) return;
    try {
      await api(endpoint + '/assistant/' + id, { method: 'DELETE' });
      setDrafts((items) => items.filter((d) => d.id !== id));
    } catch (err) {
      setError(String(err));
    }
  }

  async function edit(book: Book, copy = false) {
    try {
      const project = await request<Project>('/books/' + book.id);
      setEditing(copy ? { name: project.name + ' 副本', entry: project.entry, files: project.files } : project);
    } catch (err) {
      setError(String(err));
    }
  }
  async function removeJob(job: Job) {
    if (
      !job.ended ||
      !window.confirm(
        '删除「' +
          job.book.name +
          '」的这条任务记录？本次日志、快照、采集文件及管理节点上的临时副本也会删除，原 Playbook 将保留。',
      )
    )
      return;
    try {
      await api(endpoint + '/jobs/' + job.id, { method: 'DELETE' });
      setError('');
      await refresh();
    } catch (err) {
      setError(String(err));
    }
  }
  async function remove(book: Book) {
    if (!window.confirm('删除「' + book.name + '」及其项目文件和 AI 对话？历史任务的快照仍可查看。')) return;
    try {
      await api(endpoint + '/books/' + book.id, { method: 'DELETE' });
      await refresh();
    } catch (err) {
      setError(String(err));
    }
  }
  async function loadProject(get: () => Promise<Project>) {
    setLoading(true);
    setError('');
    try {
      setEditing(await get());
      setImporting(false);
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }
  function pick(input: HTMLInputElement) {
    const list = Array.from(input.files ?? []);
    input.value = '';
    if (list.length) void loadProject(() => importFiles(list));
  }
  function retry(job: Job, ids: string[]) {
    const selected = machines.filter((m) => ids.includes(m.id));
    setDetail('');
    if (
      selected.length !== ids.length ||
      selected.some((m) => !job.targets.some((t) => t.id === m.id && t.host === m.host && t.port === m.port))
    ) {
      setError('历史机器已删除或地址有变化，请重新选择机器新建任务');
      return;
    }
    setRepeat(job);
    setChosen(selected);
    setSelectBook(true);
  }
  const matchingBooks = books.filter((book) =>
    [book.name, book.entry].some((s) => s.toLowerCase().includes(bookQuery.trim().toLowerCase())),
  );
  const filtered = useMemo(() => filterJobs(jobs, filters), [jobs, filters]);
  const targets = targetList && filtered.find((job) => job.id === targetList.jobId)?.targets;

  useLayoutEffect(() => {
    if (!targetList) return;
    const { anchor } = targetList;
    const panel = listRef.current;
    if (!panel || !anchor.isConnected) {
      setTargetList(undefined);
      return;
    }
    const position = () => {
      const rect = anchor.getBoundingClientRect();
      const gap = 8;
      const width = panel.offsetWidth;
      const height = panel.offsetHeight;
      const left = rect.right + width + 2 * gap <= window.innerWidth
        ? rect.right + gap
        : rect.left - width - gap;
      panel.style.left = Math.max(gap, left) + 'px';
      panel.style.top = Math.max(gap, Math.min(rect.top, window.innerHeight - height - gap)) + 'px';
    };
    const dismiss = (event: Event) => {
      const node = event.target as Node;
      if (!anchor.contains(node) && !panel.contains(node)) setTargetList(undefined);
    };
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setTargetList(undefined);
        anchor.focus({ preventScroll: true });
      }
    }
    function onScroll(event: Event) {
      if (event.target !== panel) setTargetList(undefined);
    }
    position();
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('focusin', dismiss);
    document.addEventListener('keydown', escape);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', position);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('focusin', dismiss);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', position);
    };
  }, [targetList, targets]);

  return (
    <div className="page ab">
      <div className="page-head">
        <div>
          <h1>Ansible</h1>
          {data && (
            <p className="muted">
              管理节点　{machineLabel(data.controller.name, data.controller.host)} · {data.controller.username}
            </p>
          )}
        </div>
        <div className="row">
          <button
            className="btn ab-library-button"
            disabled={!data}
            onClick={() => {
              setBookQuery('');
              setLibraryOpen(true);
            }}
          >
            Playbook
          </button>
          <button
            className="btn primary"
            disabled={active || !data}
            onClick={() => {
              setRepeat(undefined);
              setChosen([]);
              setSelecting(true);
            }}
          >
            {active ? '任务运行中' : '＋ 新建任务'}
          </button>
        </div>
      </div>
      {error && !libraryOpen && !importing && (
        <div className="banner error" role="alert">
          {error}
          <button className="icon-btn" onClick={() => setError('')}>
            ×
          </button>
        </div>
      )}
      {libraryOpen && !editing && !importing && (
        <Modal wide title="Playbook 管理" onClose={() => setLibraryOpen(false)}>
          <div className="row ab-library-tools">
            <input
              type="search"
              placeholder="搜索名称或入口文件"
              aria-label="搜索 Playbook"
              value={bookQuery}
              onChange={(e) => setBookQuery(e.target.value)}
            />
            <div className="spacer" />
            <button
              className="btn ghost"
              onClick={() => {
                setError('');
                setImporting(true);
              }}
            >
              导入
            </button>
            <button className="btn primary" onClick={() => setEditing(newBook())}>
              ＋ 新建 Playbook
            </button>
          </div>
          {error && (
            <div className="banner error" role="alert">
              {error}
            </div>
          )}
          {drafts.map((d) => (
            <div key={d.id} className="row ab-draft">
              <span>未保存的对话 · {d.name || d.entry}</span>
              <div className="spacer" />
              <button className="ab-action" onClick={() => resume(d.id)}>
                继续对话
              </button>
              <button className="ab-action ab-delete" onClick={() => discard(d.id)}>
                删除
              </button>
            </div>
          ))}
          <div className="table-card ab-library-list">
            <table>
              <thead>
                <tr>
                  <th>名称</th>
                  <th>更新时间</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {matchingBooks.map((book) => (
                  <tr key={book.id}>
                    <td>
                      <button className="ab-name" title={book.name} onClick={() => edit(book)}>
                        {book.name}
                      </button>
                      <small className="muted">{book.entry}</small>
                    </td>
                    <td>{new Date(book.updated).toLocaleString()}</td>
                    <td>
                      <div className="row">
                        <button className="ab-action" onClick={() => edit(book)}>
                          编辑
                        </button>
                        <button className="ab-action" onClick={() => edit(book, true)}>
                          复制
                        </button>
                        <button className="ab-action" onClick={() => remove(book)}>
                          删除
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!matchingBooks.length && (
              <p className="ab-empty muted">
                {books.length ? '没有匹配的 Playbook' : '新建 Playbook 或导入已有的 YAML 文件和项目目录。'}
              </p>
            )}
          </div>
        </Modal>
      )}
      <div className="row ab-history">
        <h2>任务</h2>
        <div className="spacer" />
        {hasFilters && (
          <button className="ab-action" onClick={() => setFilters({})}>
            清除全部筛选
          </button>
        )}
      </div>
      <div className="table-card ab-table">
        <table>
          <colgroup>
            <col style={{ width: '15%' }} />
            <col style={{ width: '9%' }} />
            <col style={{ width: '14%' }} />
            <col style={{ width: '14%' }} />
            <col style={{ width: '14%' }} />
            <col style={{ width: '16%' }} />
            <col style={{ width: '8.5%' }} />
            <col style={{ width: '9.5%' }} />
          </colgroup>
          <thead>
            <tr>
              <th>Playbook</th>
              {filterColumns.map((column) => (
                <FilterHeading key={column} column={column} filters={filters} onChange={setFilters} />
              ))}
              <th>耗时</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((j) => (
              <tr key={j.id}>
                <td>
                  <button className="ab-name" title={j.book.name} onClick={() => setDetail(j.id)}>
                    {j.book.name}
                  </button>
                </td>
                <td>{modes[j.mode]}</td>
                {(['name', 'host'] as const).map((field) => (
                  <td key={field} title={j.targets.length === 1 ? j.targets[0][field] : undefined}>
                    {j.targets.length > 1 ? (
                      <button
                        type="button"
                        className="ab-target-count"
                        aria-label={`查看任务的 ${j.targets.length} 台机器`}
                        aria-expanded={targetList?.jobId === j.id && targetList.field === field}
                        onClick={(event) => {
                          const anchor = event.currentTarget;
                          setTargetList((old) => old?.anchor === anchor ? undefined : { anchor, jobId: j.id, field });
                        }}
                      >
                        {j.targets.length} 台
                      </button>
                    ) : (
                      j.targets[0]?.[field] ?? '—'
                    )}
                  </td>
                ))}
                <td>
                  <span title={j.error} className={'ab-status ' + j.state}>
                    {states[j.state]}
                    {j.failed ? ' · ' + j.failed + ' 台失败' : ''}
                  </span>
                </td>
                <td>{new Date(j.started).toLocaleString()}</td>
                <td>{duration(j)}</td>
                <td>
                  <div className="row ab-job-actions">
                    <button className="ab-action" onClick={() => setDetail(j.id)}>
                      详情
                    </button>
                    <button className="ab-action ab-delete" disabled={!j.ended} onClick={() => removeJob(j)}>
                      删除
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!filtered.length && (
          <p className="ab-empty muted">{!data ? '正在加载…' : hasFilters ? '没有匹配的任务' : '暂无任务'}</p>
        )}
      </div>
      {targets && (
        <div className="table-card ab-target-list" ref={listRef} tabIndex={0}>
          <table aria-label="任务机器清单">
            <thead>
              <tr>
                <th scope="col">主机名</th>
                <th scope="col">IP 地址</th>
              </tr>
            </thead>
            <tbody>
              {targets.map((target) => (
                <tr key={target.id}>
                  <td>{target.name}</td>
                  <td>{target.host}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {importing && (
        <Modal title="导入 Playbook" onClose={() => !loading && setImporting(false)}>
          {error && <div className="banner error">{error}</div>}
          <div className="row">
            <button className="btn" disabled={loading} onClick={() => fileInput.current?.click()}>
              选择 YAML 文件
            </button>
            <button className="btn" disabled={loading} onClick={() => folderInput.current?.click()}>
              选择项目目录
            </button>
            <input type="file" accept=".yaml,.yml" hidden ref={fileInput} onChange={(e) => pick(e.target)} />
            <input
              type="file"
              hidden
              ref={folderInput}
              {...{ webkitdirectory: '' }}
              onChange={(e) => pick(e.target)}
            />
          </div>
          <label className="field ab-remote">
            <span>从 k8s-master 导入文件或项目目录</span>
            <input
              value={remotePath}
              onChange={(e) => setRemotePath(e.target.value)}
              placeholder="/home/ansiblesa/playbooks/site.yml"
            />
          </label>
          <button
            className="btn primary"
            disabled={loading || !remotePath.trim()}
            onClick={() => loadProject(() => request<Project>('/import', { path: remotePath.trim() }))}
          >
            {loading ? '读取中…' : '读取管理节点文件'}
          </button>
          <p className="muted small-text">仅导入选定的项目，目录中的隐藏文件会跳过。保存前可检查文件和入口。</p>
        </Modal>
      )}
      {editing && (
        <Editor
          initial={editing}
          theme={theme}
          onClose={() => setEditing(undefined)}
          onSaved={() => {
            setEditing(undefined);
            setBookQuery('');
            void refresh();
          }}
        />
      )}
      {selecting && (
        <MachinePicker
          ansible
          selected={chosen.map((m) => m.id)}
          creating={false}
          requireSelection
          onManage={manage}
          onClose={() => setSelecting(false)}
          onSave={async (ids, items) => {
            setChosen(items.filter((m) => ids.includes(m.id)));
            setSelectBook(true);
          }}
        />
      )}
      {selectBook &&
        !importing &&
        !editing &&
        (!books.length && !repeat ? (
          <Modal title="选择 Playbook" onClose={() => setSelectBook(false)}>
            <p>已选 {chosen.length} 台机器，请先添加 Playbook。</p>
            <div className="row">
              <button className="btn primary" onClick={() => setEditing(newBook())}>
                新建 Playbook
              </button>
              <button className="btn" onClick={() => setImporting(true)}>
                导入
              </button>
            </div>
          </Modal>
        ) : (
          <RunDialog
            machines={chosen}
            books={books}
            retry={repeat}
            back={() => {
              setSelectBook(false);
              setSelecting(true);
            }}
            close={() => setSelectBook(false)}
            started={(id) => {
              setSelectBook(false);
              setDetail(id);
              void refresh();
            }}
          />
        ))}
      {detail && !snapshot && (
        <JobDialog
          id={detail}
          close={() => {
            setDetail('');
            void refresh();
          }}
          showSnapshot={setSnapshot}
          retry={retry}
          active={active}
        />
      )}
      {snapshot && (
        <Editor
          locked
          theme={theme}
          initial={snapshot}
          onClose={() => setSnapshot(undefined)}
          onSaved={() => {}}
        />
      )}
    </div>
  );
}
