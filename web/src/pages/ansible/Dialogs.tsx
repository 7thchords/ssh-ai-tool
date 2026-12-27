import { useEffect, useRef, useState } from 'react';
import { Modal } from '../../components/Modal';
import { machineLabel } from '../../machineLabel';
import type { Machine } from '../../types';
import {
  contents,
  duration,
  endpoint,
  modes,
  states,
  request,
  type Project,
  type Mode,
  type Book,
  type Job,
  type Detail,
} from './model';

export function RunDialog({
  machines,
  books,
  retry,
  back,
  close,
  started,
}: {
  machines: Machine[];
  books: Book[];
  retry?: Job;
  back: () => void;
  close: () => void;
  started: (id: string) => void;
}) {
  const [bookId, setBook] = useState(retry?.book.id || books[0]?.id || '');
  const [preview, setPreview] = useState<Project>();
  const [mode, setMode] = useState<Mode>(
    retry?.mode === 'check' && retry.state === 'success' ? 'run' : (retry?.mode ?? 'check'),
  );
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [onDemand, setOnDemand] = useState(!!retry?.onDemand);
  useEffect(() => {
    let live = true;
    setPreview(undefined);
    setError('');
    if (bookId)
      request<Project>(retry ? '/jobs/' + retry.id + '/snapshot' : '/books/' + bookId)
        .then((p) => {
          if (live) setPreview(p);
        })
        .catch((e) => {
          if (live) setError(String(e));
        });
    return () => {
      live = false;
    };
  }, [bookId, retry]);
  async function submit() {
    if (!preview || busy) return;
    setBusy(true);
    try {
      const job = await request<Job>('/jobs', {
        selected: machines.map(({ id, name, host, port }) => ({ id, name, host, port })),
        mode,
        bookId,
        revision: preview.revision,
        snapshotId: retry?.id,
        onDemand,
      });
      started(job.id);
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  }
  return (
    <Modal
      wide
      title={retry ? '重新执行 · 历史快照' : '新建任务 · 选择 Playbook'}
      onClose={() => !busy && close()}
      footer={
        <>
          {!retry && (
            <button className="btn ghost" onClick={back} disabled={busy}>
              上一步
            </button>
          )}
          <div className="spacer" />
          <button className="btn" disabled={busy} onClick={close}>
            取消
          </button>
          <button className="btn primary" disabled={busy || !preview || preview.id !== bookId} onClick={submit}>
            {busy ? '提交中…' : mode === 'run' ? '确认执行 · ' + machines.length + ' 台' : '开始检查'}
          </button>
        </>
      }
    >
      {error && <div className="banner error">{error}</div>}
      <div className="ab-targets">
        {machines.map((m) => (
          <span key={m.id}>{machineLabel(m.name, m.host)}</span>
        ))}
      </div>
      <label className="field">
        <span>Playbook</span>
        <select value={bookId} disabled={!!retry || busy} onChange={(e) => setBook(e.target.value)}>
          {(retry ? [retry.book] : books).map((b) => (
            <option value={b.id} key={b.id}>
              {b.name} · {b.entry}
            </option>
          ))}
        </select>
      </label>
      {preview && <pre className="ab-output ab-preview">{contents(preview.files[preview.entry])}</pre>}
      <div className="row ab-modes">
        {(['syntax', 'check', 'run'] as const).map((k) => (
          <label key={k} className="check">
            <input type="radio" name="mode" checked={mode === k} disabled={busy} onChange={() => setMode(k)} />
            {modes[k]}
          </label>
        ))}
      </div>
      {mode !== 'syntax' && (
        <label className="check ab-remote">
          <input type="checkbox" checked={onDemand} onChange={(e) => setOnDemand(e.target.checked)} />
          采集文件仅保留在管理节点，7 天内按需取回
        </label>
      )}
      <p className="muted small-text">
        {mode === 'syntax'
          ? '使用 --syntax-check 校验剧本语法。'
          : mode === 'check'
            ? '使用 --check 预估变更。部分模块可能跳过，显式关闭 check_mode 的步骤仍会执行。'
            : '将在所选机器上执行剧本。委派任务和本地操作可能在其他主机上运行。'}
      </p>
    </Modal>
  );
}

const hostStates: Record<string, string> = {
  running: '执行中',
  ok: '成功',
  failed: '失败',
  skipped: '跳过',
  unreachable: '无法连接',
  ignored: '已忽略',
};
declare global {
  interface Window {
    ansibleLogs?: { save: (id: string) => Promise<boolean> };
  }
}

export function JobDialog({
  id,
  close,
  showSnapshot,
  retry,
  active,
}: {
  id: string;
  close: () => void;
  showSnapshot: (p: Project) => void;
  retry: (j: Job, ids: string[]) => void;
  active: boolean;
}) {
  const [job, setJob] = useState<Detail>();
  const [savingLog, setSavingLog] = useState(false);
  const [logNotice, setLogNotice] = useState('');
  async function saveLog() {
    if (!window.ansibleLogs || savingLog) return;
    setSavingLog(true);
    setLogNotice('');
    try {
      if (await window.ansibleLogs.save(id)) setLogNotice('日志已保存');
    } catch (error) {
      setLogNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setSavingLog(false);
    }
  }
  const [error, setError] = useState('');
  const log = useRef<HTMLPreElement>(null);
  const [collecting, setCollecting] = useState<number>();
  async function collect(index: number) {
    setCollecting(index);
    try {
      await request('/jobs/' + id + '/collect/' + index, {});
      setJob(await request<Detail>('/jobs/' + id));
      setError('');
    } catch (err) {
      setError(String(err));
    } finally {
      setCollecting(undefined);
    }
  }
  const follow = useRef(true);
  useEffect(() => {
    let live = true;
    let timer: number;
    async function load() {
      try {
        const data = await request<Detail>('/jobs/' + id);
        if (!live) return;
        setJob(data);
        setError('');
        if (data.ended) return;
      } catch (err) {
        if (live) setError(String(err));
      }
      if (live) timer = window.setTimeout(load, 1500);
    }
    void load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [id]);
  useEffect(() => {
    if (follow.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [job?.log]);
  const failed =
    job?.targets
      .filter((t) => ['failed', 'unreachable'].includes(job.progress[t.alias]?.status))
      .map((t) => t.id) || [];
  const download = endpoint + '/jobs/' + id + '/download/';
  return (
    <Modal
      wide
      title={job?.book.name || '任务详情'}
      onClose={close}
      footer={
        <>
          <button
            className="btn ghost"
            onClick={() =>
              request<Project>('/jobs/' + id + '/snapshot')
                .then(showSnapshot)
                .catch((e) => setError(String(e)))
            }
          >
            查看快照
          </button>
          <div className="spacer" />
          {!!job?.ended && (
            <>
              {failed.length > 0 && (
                <button className="btn" disabled={active} onClick={() => retry(job, failed)}>
                  仅重试失败机器
                </button>
              )}
              <button
                className="btn primary"
                disabled={active}
                onClick={() =>
                  retry(
                    job,
                    job.targets.map((t) => t.id),
                  )
                }
              >
                {job.mode === 'check' && job.state === 'success' ? '转正式执行' : '重新执行'}
              </button>
            </>
          )}
          <button className="btn" onClick={close}>
            关闭
          </button>
        </>
      }
    >
      {error && <div className="banner error">{error}</div>}
      {job && (
        <>
          <div className="row ab-job-head">
            <span className={'ab-status ' + job.state}>{states[job.state]}</span>
            <span>{modes[job.mode]}</span>
            <span className="muted">
              {new Date(job.started).toLocaleString()} · {duration(job)}
            </span>
            <div className="spacer" />
            {job.code != null && <span>退出码 {job.code}</span>}
          </div>
          {job.error && <div className="banner error">{job.error}</div>}
          {job.mode !== 'syntax' && (
            <div className="ab-hosts">
              {job.targets.map((t) => {
                const result = job.progress[t.alias];
                const fail = result?.failure;
                const summary = result?.summary;
                return (
                  <div key={t.id}>
                    <div className="row">
                      <strong>{machineLabel(t.name, t.host)}</strong>
                      <div className="spacer" />
                      {summary && (
                        <small className="muted">
                          成功 {summary.ok}　变更 {summary.changed}　跳过 {summary.skipped}　失败{' '}
                          {summary.failures}　不可达 {summary.unreachable}
                        </small>
                      )}
                      <span className={'ab-status ' + result?.status}>
                        {result ? hostStates[result.status] : job.ended ? '无结果' : '等待中'}
                      </span>
                    </div>
                    {result?.task && !fail && <small className="muted">{result.task}</small>}
                    {fail && (
                      <pre className="ab-failure">
                        {[
                          fail.task,
                          fail.location,
                          fail.msg,
                          fail.rc && 'rc=' + fail.rc,
                          fail.stdout,
                          fail.stderr,
                        ]
                          .filter(Boolean)
                          .join('\n')}
                      </pre>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          <div className="row ab-log-label">
            <strong>执行日志</strong>
            <div className="spacer" />
            {logNotice && <small role="status">{logNotice}</small>}
            {!!job.log &&
              (window.ansibleLogs ? (
                <button className="ab-action" onClick={saveLog} disabled={savingLog}>
                  {savingLog ? '保存中…' : '下载完整日志'}
                </button>
              ) : (
                <a href={download + 'log'} download>
                  下载完整日志
                </a>
              ))}
          </div>
          {job.truncated && <small className="muted">显示最近 128 KiB</small>}
          <pre
            ref={log}
            className="ab-output"
            onScroll={(e) => {
              const el = e.currentTarget;
              follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 30;
            }}
          >
            {job.log || (job.expired ? '完整日志已过保留期' : job.ended ? '无日志' : '正在等待管理节点输出…')}
          </pre>
          {job.artifacts.length > 0 && (
            <div className="ab-artifacts">
              <strong>采集文件</strong>
              {job.artifacts.map((file, i) =>
                file.pending ? (
                  <div className="row" key={i}>
                    {file.name} · {file.size.toLocaleString()} B
                    <button
                      className="btn small"
                      disabled={job.cleared || collecting != null}
                      onClick={() => collect(i)}
                    >
                      {job.cleared ? '已过期' : collecting === i ? '同步中…' : '从管理节点取回'}
                    </button>
                  </div>
                ) : (
                  <a key={i} href={download + i} download>
                    {file.name} · {file.size.toLocaleString()} B ↓
                  </a>
                ),
              )}
            </div>
          )}
        </>
      )}
    </Modal>
  );
}
