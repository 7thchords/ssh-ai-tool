import { useEffect, useRef, useState } from 'react';
import { basicSetup, EditorView } from 'codemirror';
import { keymap } from '@codemirror/view';
import { yaml } from '@codemirror/lang-yaml';
import { oneDark } from '@codemirror/theme-one-dark';
import { zipSync } from 'fflate';
import type { Theme } from '../../theme';
import { PlaybookAssistant } from './PlaybookAssistant';
import { Modal } from '../../components/Modal';
import { contents, decode, encode, request, type Project } from './model';

export function newBook(): Project {
  const sample =
    '---\n- name: 检查主机名\n  hosts: all\n  gather_facts: false\n  tasks:\n    - name: 显示主机名\n      ansible.builtin.debug:\n        msg: "{{ inventory_hostname }}"\n';
  return { name: '', entry: 'main.yml', files: { 'main.yml': encode(new TextEncoder().encode(sample)) } };
}

export async function importFiles(list: File[]) {
  const files: Record<string, string> = {};
  if (list.reduce((sum, f) => sum + f.size, 0) > 32 * 1024 ** 2 || list.length > 1000)
    throw Error('项目最大 32 MiB，最多 1000 个文件');
  const folder = list[0].webkitRelativePath.split('/')[0];
  for (const file of list) {
    const relative = file.webkitRelativePath?.split('/').slice(1).join('/') || file.name;
    if (relative.split('/').some((part) => part.startsWith('.'))) continue;
    files[relative] = encode(new Uint8Array(await file.arrayBuffer()));
  }
  const names = Object.keys(files);
  const entry = names.find((n) => /^(main|site)\.ya?ml$/i.test(n)) || names.find((n) => /\.ya?ml$/i.test(n));
  if (!entry) throw Error('未找到 YAML 文件');
  return { name: folder || entry, entry, files };
}

function download(project: Project) {
  const files = Object.entries(project.files);
  const single = files.length === 1;
  const bytes = single
    ? decode(files[0][1])
    : zipSync(Object.fromEntries(files.map(([k, v]) => [k, decode(v)])), { level: 1 });
  const a = document.createElement('a');
  a.download = single ? project.entry.split('/').pop()! : project.name + '.zip';
  a.href = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'application/octet-stream' }));
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

function Source({
  viewRef,
  file,
  theme,
  text,
  onEdit,
  locked,
}: {
  viewRef: React.MutableRefObject<EditorView | null>;
  file: string;
  theme: Theme;
  text: string;
  onEdit: (v: string) => void;
  locked: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const view = new EditorView({
      doc: text,
      parent: root.current!,
      extensions: [
        basicSetup,
        /\.ya?ml$/i.test(file) ? yaml() : [],
        theme === 'dark' ? oneDark : [],
        EditorView.editable.of(!locked),
        keymap.of([
          {
            key: 'Tab',
            run(editor) {
              if (locked || editor.state.selection.main.empty === false) return false;
              editor.dispatch(editor.state.replaceSelection('  '));
              return true;
            },
          },
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) onEdit(update.state.doc.toString());
        }),
      ],
    });
    viewRef.current = view;
    return () => {
      viewRef.current = null;
      view.destroy();
    };
  }, [file, theme, locked]);
  return <div className="ab-code" ref={root} />;
}

export function Editor({
  initial,
  theme,
  onClose,
  onSaved,
  locked = false,
}: {
  initial: Project;
  theme: Theme;
  onClose: () => void;
  onSaved: () => void;
  locked?: boolean;
}) {
  const [project, setProject] = useState(initial);
  const [bookId] = useState(() => initial.id ?? initial.draftId ?? crypto.randomUUID());
  const [file, setFile] = useState(project.entry);
  const missingName = !locked && !project.name.trim();
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const content = contents(project.files[file]);
  const entryText = file === project.entry ? content : contents(project.files[project.entry]);
  const missingEntry = !locked && !entryText?.trim();
  const paths = Object.keys(project.files);
  const upload = useRef<HTMLInputElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const [assistant, setAssistant] = useState<'off' | 'open' | 'hidden'>(initial.draftId ? 'open' : 'off');
  const [applied, setApplied] = useState<{ entry: string; before: string; after: string }>();
  const showAI = assistant === 'open';
  function replaceEntry(code: string) {
    const view = viewRef.current;
    if (!view || file !== project.entry) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: code },
      selection: { anchor: 0 },
      scrollIntoView: true,
    });
    view.focus();
    setError('');
  }
  function apply(code: string) {
    if (content === null || file !== project.entry) return;
    setApplied({ entry: project.entry, before: content, after: code });
    replaceEntry(code);
  }
  function close() {
    if (!busy && (project === initial || window.confirm('放弃未保存的修改？'))) onClose();
  }
  function add(name: string, data = '') {
    name = name.trim();
    if (
      !name ||
      Object.hasOwn(project.files, name) ||
      name.split('/').some((p) => !p || p === '.' || p === '..')
    ) {
      setError('请输入未使用的相对文件路径');
      return;
    }
    setProject((p) => ({ ...p, files: { ...p.files, [name]: data } }));
    setFile(name);
    setPath('');
    setError('');
  }
  function remove() {
    if (file === project.entry || !window.confirm('从项目移除 ' + file + '？')) return;
    const files = { ...project.files };
    delete files[file];
    setProject({ ...project, files });
    setFile(project.entry);
  }
  async function save() {
    setBusy(true);
    try {
      await request('/books', initial.id ? project : { ...project, draftId: bookId });
      onSaved();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      wide
      title={locked ? '执行快照' : initial.id ? '编辑 Playbook' : '新建 Playbook'}
      onClose={close}
      footer={
        <>
          <button className="btn ghost" onClick={() => download(project)}>
            导出{paths.length > 1 ? ' ZIP' : ''}
          </button>
          {!locked &&
            applied &&
            file === project.entry &&
            applied.entry === file &&
            applied.after === content && (
              <button
                className="btn ghost"
                disabled={busy}
                onClick={() => {
                  replaceEntry(applied.before);
                  setApplied(undefined);
                }}
              >
                撤销应用
              </button>
            )}
          <div className="spacer" />
          <button className="btn" onClick={close} disabled={busy}>
            关闭
          </button>
          {!locked && (
            <button className="btn primary" disabled={busy || missingName || missingEntry} onClick={save}>
              {busy ? '保存中…' : '校验并保存'}
            </button>
          )}
        </>
      }
    >
      {error && <div className="banner error">{error}</div>}
      <div className="ab-fields">
        <label className="field">
          <span>
            名称 {!locked && <span className="ab-required">*</span>}{' '}
            {missingName && (
              <span id="ab-name-error" className="ab-required">
                请输入 Playbook 名称
              </span>
            )}
          </span>
          <input
            required={!locked}
            maxLength={100}
            aria-invalid={missingName}
            aria-describedby={missingName ? 'ab-name-error' : undefined}
            value={project.name}
            placeholder="例如：系统巡检"
            disabled={locked}
            onChange={(e) => setProject({ ...project, name: e.target.value })}
          />
        </label>
        <label className="field">
          <span>
            入口文件 {!locked && <span className="ab-required">*</span>}{' '}
            {missingEntry && (
              <span id="ab-entry-error" className="ab-required">
                {entryText === null ? '请选择 UTF-8 文本' : '内容不能为空'}
              </span>
            )}
          </span>
          <select
            required={!locked}
            aria-invalid={missingEntry}
            aria-describedby={missingEntry ? 'ab-entry-error' : undefined}
            value={project.entry}
            disabled={locked}
            onChange={(e) => {
              setProject({ ...project, entry: e.target.value });
              setFile(e.target.value);
            }}
          >
            {paths
              .filter((n) => /\.ya?ml$/i.test(n))
              .map((n) => (
                <option key={n}>{n}</option>
              ))}
          </select>
        </label>
        {!locked && (
          <button
            className={showAI ? 'btn' : 'btn primary'}
            aria-expanded={showAI}
            disabled={busy}
            onClick={() => {
              if (showAI) setAssistant('hidden');
              else {
                setFile(project.entry);
                setAssistant('open');
              }
            }}
          >
            {showAI ? '收起助手' : 'AI 助手'}
          </button>
        )}
      </div>
      <div className={'ab-editor' + (showAI ? ' with-ai' : '')}>
        <aside hidden={showAI}>
          <div className="ab-files">
            {paths.map((n) => (
              <button key={n} title={n} className={file === n ? 'chosen' : ''} onClick={() => setFile(n)}>
                {n}
              </button>
            ))}
          </div>
          {!locked && (
            <>
              <input
                aria-label="项目相对路径"
                value={path}
                placeholder="如 vars/main.yml"
                onChange={(e) => setPath(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') add(path);
                }}
              />
              <div className="row">
                <button className="btn small" onClick={() => add(path)}>
                  新建文件
                </button>
                <button className="btn small" onClick={() => upload.current?.click()}>
                  上传
                </button>
              </div>
              <input
                type="file"
                hidden
                ref={upload}
                onChange={async (e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (!f) return;
                  if (f.size > 32 * 1024 ** 2) return setError('文件过大');
                  add(path || f.name, encode(new Uint8Array(await f.arrayBuffer())));
                }}
              />
              <button className="btn small ghost" disabled={file === project.entry} onClick={remove}>
                移除当前文件
              </button>
            </>
          )}
        </aside>
        {content === null ? (
          <p className="muted">二进制文件 · {decode(project.files[file]).length} 字节</p>
        ) : (
          <Source
            key={file}
            viewRef={viewRef}
            file={file}
            theme={theme}
            text={content}
            locked={locked}
            onEdit={(value) =>
              setProject((p) => ({
                ...p,
                files: { ...p.files, [file]: encode(new TextEncoder().encode(value)) },
              }))
            }
          />
        )}
        {assistant !== 'off' && (
          <PlaybookAssistant
            bookId={bookId}
            name={project.name}
            isDraft={!initial.id}
            visible={showAI}
            entry={project.entry}
            source={file === project.entry ? (content ?? '') : ''}
            onApply={apply}
            onHide={() => setAssistant('hidden')}
          />
        )}
      </div>
      {!locked && (
        <p className="muted small-text">
          用 hosts: all 匹配勾选的机器。可将 fetch 的 dest 设为 <code>{'"{{ ssh_ai_artifacts }}/"'}</code>
          ，在任务详情下载采集文件。
        </p>
      )}
    </Modal>
  );
}
