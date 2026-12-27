import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import './fileTransfer.css';

type Item = { name: string; dir?: boolean; size?: number; link?: boolean };
type Listing = { path: string; parent: string; entries: Item[] };
type Task = {
  id: string; name: string; size: number; bytes: number; start?: number;
  upload: boolean; target: string; external?: boolean; error?: string;
  state: 'queued' | 'running' | 'conflict' | 'done' | 'cancelled' | 'skipped' | 'failed';
};
export type Indicator = { state: 'busy' | 'failed' | 'idle'; percent: number };
export type Display = 'open' | 'minimized' | 'closed';

declare global {
  interface Window {
    sshFiles?: { request: (session: string, action: string, params?: object) => Promise<unknown> };
  }
}

async function request<T>(session: string, action: string, params?: object): Promise<T> {
  if (!window.sshFiles) throw new Error('请从桌面应用打开文件传输');
  return await window.sshFiles.request(session, action, params) as T;
}

function format(size: number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++; }
  return size.toFixed(unit ? 1 : 0) + ' ' + units[unit];
}
function describe(error: unknown) {
  return String(error instanceof Error ? error.message : error).replace(/^Error invoking remote method .*?: Error: /, '');
}

const busy = (job: Task) => ['running', 'queued', 'conflict'].includes(job.state);
const states = { running: '传输中', queued: '等待中', conflict: '已存在同名文件', done: '已完成', failed: '失败', cancelled: '已取消', skipped: '已跳过' };
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const drives = '此电脑';

function join(dir: string, name: string, remote: boolean) {
  if (dir === drives) return name;
  const sep = remote ? '/' : '\\';
  return dir.endsWith(sep) ? dir + name : dir + sep + name;
}

type Place = { name: string; path: string };

function FolderPicker({ session, initial, dismiss, choose }: {
  session: string; initial: string; dismiss: () => void; choose: (value: string) => void;
}) {
  const [folder, setFolder] = useState<Listing>({ path: '', parent: '', entries: [] });
  const [places, setPlaces] = useState<Place[]>([]);
  const [address, setAddress] = useState(initial);
  const [chosen, setChosen] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  const visit = useCallback(async (dir: string) => {
    const turn = ++seq.current;
    setLoading(true);
    setError('');
    setChosen('');
    try {
      const result = await request<Listing>(session, 'list', { remote: false, path: dir, directoriesOnly: true });
      if (turn !== seq.current) return;
      result.entries.sort((a, b) => collator.compare(a.name, b.name));
      setFolder(result);
      setAddress(result.path);
      box.current?.querySelector('.ft-folders')?.scrollTo(0, 0);
    } catch (e) {
      if (turn === seq.current) setError(describe(e));
    } finally {
      if (turn === seq.current) setLoading(false);
    }
  }, [session]);
  useEffect(() => {
    void visit(initial);
    void request<Place[]>(session, 'places').then(setPlaces).catch(e => setError(describe(e)));
    box.current?.focus();
    return () => { seq.current++; };
  }, [initial, session, visit]);

  const target = chosen ? join(folder.path, chosen, false) : folder.path;
  return <div className="ft-pick-shade" onKeyDown={e => {
    e.stopPropagation();
    if (e.key === 'Escape') dismiss();
  }}>
    <div className="ft-picker" tabIndex={-1} role="dialog" aria-label="选择本地文件夹" ref={box}>
      <header className="ft-header"><h2>选择本地文件夹</h2>
        <div className="ft-window-controls"><button aria-label="关闭路径选择" onClick={dismiss}>×</button></div>
      </header>
      <div className="ft-location">
        <button disabled={!folder.parent} title="上一级" onClick={() => visit(folder.parent)}>↑</button>
        <input aria-label="选择器地址" value={address} onChange={e => { setAddress(e.target.value); setChosen(''); }}
          onKeyDown={e => { if (!e.nativeEvent.isComposing && e.key === 'Enter') void visit(address); }}/>
        <button onClick={() => visit(address)}>转到</button>
      </div>
      <div className="ft-picker-body">
        <div className="ft-folders">
          {loading && <p>正在读取目录…</p>}
          {error && <p className="ft-error">{error}</p>}
          {!error && !loading && !folder.entries.length && <p>此目录下没有子文件夹</p>}
          {folder.entries.map(f => <button key={f.name} disabled={loading} title={f.name}
            aria-pressed={chosen === f.name} onClick={() => { setAddress(folder.path); setChosen(f.name); }}
            onDoubleClick={() => visit(join(folder.path, f.name, false))}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void visit(join(folder.path, f.name, false)); } }}>
            <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true">
              <path fill="#dfa640" d="M2 5a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z"/>
            </svg>
            <span>{f.name}</span>
          </button>)}
        </div>
        <aside className="ft-places">
          <strong>常用位置</strong>
          {places.map(p => <button key={p.name} title={p.path} aria-pressed={folder.path === p.path}
            onClick={() => visit(p.path)}>{p.name}</button>)}
          <button onClick={() => visit(drives)} aria-pressed={folder.path === drives}>{drives}</button>
        </aside>
      </div>
      <footer>
        <span title={target}>{target}</span>
        <button onClick={dismiss}>取消</button>
        <button className="ft-choose" disabled={loading || !target || target === drives}
          onClick={() => address === folder.path ? choose(target) : visit(address)}>选择文件夹</button>
      </footer>
    </div>
  </div>;
}

function Directory({ session, remote, refresh, notice, onQueued, account }: {
  session: string; remote: boolean; refresh: number; notice: (text: string) => void;
  onQueued: () => void; account: string;
}) {
  const [folder, setFolder] = useState<Listing>({ path: '', parent: '', entries: [] });
  const [chosen, setChosen] = useState<string[]>([]);
  const anchor = useRef(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [menu, setMenu] = useState<{ x: number; y: number }>();
  const [picking, setPicking] = useState(false);
  const [draft, setDraft] = useState<string>();
  const address = draft ?? folder.path;
  const pane = useRef<HTMLDivElement>(null);

  const sequence = useRef(0);
  const path = useRef('');
  const go = useCallback(async (target: string) => {
    const turn = ++sequence.current;
    setLoading(true);
    setError('');
    setMenu(undefined);

    try {
      const result = await request<Listing>(session, 'list', { remote, path: target });
      if (turn !== sequence.current) return;
      result.entries.sort((a, b) => Number(!!b.dir) - Number(!!a.dir) || collator.compare(a.name, b.name));
      if (path.current !== result.path) {
        setChosen([]);
        anchor.current = 0;
        pane.current?.querySelector('.ft-list')?.scrollTo(0, 0);
      } else {
        const names = new Set(result.entries.map(entry => entry.name));
        setChosen(items => items.filter(name => names.has(name)));
      }
      path.current = result.path;
      setFolder(result);
    } catch (e) {
      if (turn === sequence.current) setError(describe(e));
    } finally {
      if (turn === sequence.current) setLoading(false);
    }
  }, [session, remote]);
  useEffect(() => {
    void go(path.current);
    return () => { sequence.current++; };
  }, [go, refresh]);

  const selection = new Set(chosen);
  const canCopy = !loading && chosen.length > 0 && !folder.entries.some(file => (file.dir || file.link) && selection.has(file.name));
  const canPaste = !loading && !!folder.path && folder.path !== drives;
  const operate = async (action: 'copy' | 'paste') => {
    setMenu(undefined);
    if (action === 'copy' && !canCopy) return notice('请选择普通文件，可按 Ctrl 或 Shift 多选');
    if (action === 'paste' && !canPaste) return;
    try {
      if (action === 'copy') notice('正在准备所选文件…');
      const count = await request<number>(session, action, { remote, path: folder.path, names: chosen });
      if (action === 'copy') {
        notice('已复制 ' + count + ' 个' + (remote ? '远端' : '本地') + '文件，可到' +
          (remote ? '左侧或 Windows 资源管理器' : '右侧远端目录') + '粘贴');
      } else {
        notice('');
        onQueued();
      }
    } catch (e) { notice(describe(e)); }
  };
  const key = (event: KeyboardEvent) => {
    if (event.target instanceof HTMLInputElement) return;
    if (event.key === 'Escape' && menu) {
      event.stopPropagation();
      setMenu(undefined);
      pane.current?.focus();
    }
    if (!event.ctrlKey || event.altKey || event.metaKey) return;
    const k = event.key.toLowerCase();
    if (!['c', 'v', 'a'].includes(k)) return;
    event.preventDefault();
    event.stopPropagation();
    if (k === 'a') setChosen(folder.entries.filter(f => !f.dir && !f.link).map(f => f.name));
    else if (!event.repeat) void operate(k === 'c' ? 'copy' : 'paste');
  };
  return (
    <section ref={pane} className="ft-pane" tabIndex={0} aria-label={remote ? '远端服务器' : '本地电脑'}
      onKeyDown={key} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setMenu(undefined); }}
      onMouseDown={e => { if (!(e.target as Element).closest('.ft-menu')) setMenu(undefined); }}>
      <div className="ft-tools">
        <strong>{remote ? '远端服务器' : '本地电脑'}</strong>
        {remote && <span title={account}>{account}</span>}
        <button title="上一级" aria-label="上一级" disabled={!folder.parent} onClick={() => go(folder.parent)}>↑</button>
        <button title="刷新" aria-label="刷新" onClick={() => go(folder.path)}>↻</button>
      </div>
      <div className="ft-address-row">
        <input className="ft-address" aria-label={remote ? '远端路径' : '本地路径'}
          spellCheck={false} autoComplete="off" title={address} value={address}
          onFocus={e => e.currentTarget.select()} onChange={e => setDraft(e.target.value)}
          onBlur={() => setDraft(undefined)}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Escape') {
              e.stopPropagation();
              setDraft(undefined);
              pane.current?.focus();
            } else if (e.key === 'Enter') {
              e.preventDefault();
              void go(e.currentTarget.value);
              pane.current?.focus();
            }
          }} />
        {!remote && <button className="ft-browse" title="选择路径" aria-label="选择路径" onClick={() => setPicking(true)}>
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7"
            strokeLinejoin="round" aria-hidden="true">
            <path d="M3 18V6a2 2 0 0 1 2-2h5l3 3h7v3H7l-4 9h16l3-9h-3" />
          </svg>
          选择路径
        </button>}
      </div>
      {picking && <FolderPicker session={session} initial={folder.path}
        dismiss={() => { setPicking(false); pane.current?.focus(); }}
        choose={dir => { setPicking(false); void go(dir); pane.current?.focus(); }} />}
      <div className="ft-fields"><span>名称</span><span>大小</span></div>
      <div className="ft-list" role="listbox" aria-multiselectable="true"
        onMouseDown={e => { if (e.target === e.currentTarget) { setChosen([]); pane.current?.focus(); } }}
        onContextMenu={e => {
          e.preventDefault();
          const box = pane.current!.getBoundingClientRect();
          pane.current?.focus();
          setMenu({ x: Math.min(e.clientX - box.left, box.width - 124), y: Math.min(e.clientY - box.top, box.height - 88) });
        }}>
        {error && <div className="ft-error">{error}</div>}
        {loading && <p>正在读取目录…</p>}
        {!loading && !error && !folder.entries.length && <p>此文件夹为空</p>}
        {folder.entries.map((f, i) => <button key={f.name} className="ft-file" role="option" aria-selected={selection.has(f.name)}
          title={f.name} disabled={loading} onContextMenu={() => { if (!selection.has(f.name)) setChosen([f.name]); }}
          onClick={e => {
            if (e.shiftKey) setChosen(folder.entries.slice(Math.min(anchor.current, i), Math.max(anchor.current, i) + 1)
              .filter(item => !item.dir && !item.link).map(item => item.name));
            else if (e.ctrlKey) setChosen(prev => prev.includes(f.name) ? prev.filter(name => name !== f.name) : [...prev, f.name]);
            else setChosen([f.name]);
            if (!e.shiftKey) anchor.current = i;
          }}
          onKeyDown={e => { if (f.dir && e.key === 'Enter') { e.preventDefault(); void go(join(folder.path, f.name, remote)); } }}
          onDoubleClick={() => f.dir && go(join(folder.path, f.name, remote))}>
          <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true">
            {f.dir ? <path fill="#dfa640" d="M2 5a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z"/> :
              <path fill="none" stroke="currentColor" strokeWidth="1.6" d="M5 2h9l5 5v15H5zM14 2v6h5M8 12h8M8 16h6"/>}
          </svg>
          <span>{f.name}</span><small>{f.link ? '链接' : f.dir ? '' : format(f.size ?? 0)}</small>
        </button>)}
      </div>
      <div className="ft-count">{folder.entries.length} 项{chosen.length > 0 && ' · 已选 ' + chosen.length + ' 项'}</div>
      {menu && (
        <div className="ft-menu" onMouseDown={e => e.preventDefault()} style={{ left: menu.x, top: menu.y }}>
          <button disabled={!canCopy} title="复制 Ctrl+C" onClick={() => operate('copy')}>复制</button>
          <button disabled={!canPaste} title="粘贴 Ctrl+V" onClick={() => operate('paste')}>粘贴</button>
        </div>
      )}
    </section>
  );
}

export function TransferIcon({ indicator }: { indicator?: Indicator }) {
  return <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {indicator?.state === 'busy' && <circle cx="12" cy="12" r="11" strokeWidth="1.8" pathLength="100"
      strokeDasharray={Math.max(5, indicator.percent) + ' 100'} transform="rotate(-90 12 12)" />}
    <path d="M5 9h14l-4-4M19 15H5l4 4" />
  </svg>;
}

export function FileTransfer({ session, machine, account, visible, minimized, onMode, onIndicator }: {
  session: string; machine: string; account: string; visible: boolean; minimized: boolean;
  onMode: (mode: Display) => void; onIndicator: (session: string, state: Indicator) => void;
}) {
  const [jobs, setJobs] = useState<Task[]>([]);
  const [notice, setNotice] = useState('');
  const [revision, setRevision] = useState([0, 0]);
  const [confirming, setConfirming] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const snapshot = useRef<string | undefined>(undefined);
  const alive = useRef(true);
  const completed = useRef(new Set<string>());
  const last = useRef('');
  const fetching = useRef(0);
  const sync = useCallback(async () => {
    const turn = ++fetching.current;
    try {
      const items = await request<Task[]>(session, 'jobs');
      if (!alive.current || turn !== fetching.current) return;
      const changed = [0, 0];
      for (const job of items) {
        if (job.state === 'done' && !completed.current.has(job.id)) {
          completed.current.add(job.id);
          if (!job.external) changed[Number(job.upload)]++;
        }
      }
      if (changed.some(Boolean)) setRevision(old => old.map((v, i) => v + changed[i]));
      const version = JSON.stringify(items);
      if (version === snapshot.current) return;
      snapshot.current = version;
      setJobs(items);
      const running = items.filter(busy);
      const total = running.reduce((sum, j) => sum + j.size, 0);
      const bytes = running.reduce((sum, j) => sum + j.bytes, 0);
      const state = running.length ? 'busy' : items.some(j => j.state === 'failed') ? 'failed' : 'idle';
      const percent = total ? Math.min(99, Math.floor(100 * bytes / total)) : 0;
      if (last.current !== state + percent) {
        last.current = state + percent;
        onIndicator(session, { state, percent });
      }
    } catch (e) {
      if (alive.current) setNotice(describe(e));
    }
  }, [session, onIndicator]);
  useEffect(() => {
    alive.current = true;
    let timer: number;
    const poll = async () => {
      await sync();
      if (alive.current) timer = window.setTimeout(poll, 450);
    };
    void poll();
    return () => {
      alive.current = false;
      window.clearTimeout(timer);
    };
  }, [sync]);
  const animate = useCallback((out: boolean) => {
    const box = dialog.current;
    const trigger = document.getElementById('files-' + session);
    if (!box || !trigger || !box.clientWidth || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const b = box.getBoundingClientRect();
    const icon = trigger.getBoundingClientRect();
    const dx = icon.left + icon.width / 2 - b.left - b.width / 2;
    const dy = icon.top + icon.height / 2 - b.top - b.height / 2;
    const tiny = { transform: 'translate(' + dx + 'px,' + dy + 'px) scale(.035)', opacity: .1 };
    const full = { transform: 'none', opacity: 1 };
    return box.animate(out ? [full, tiny] : [tiny, full], { duration: 210, easing: 'cubic-bezier(.22,.72,.22,1)' });
  }, [session]);
  useLayoutEffect(() => {
    if (!visible || minimized) return;
    dialog.current?.focus({ preventScroll: true });
    const animation = animate(false);
    return () => animation?.cancel();
  }, [visible, minimized, animate]);

  const minimize = () => {
    setConfirming(false);
    const animation = animate(true);
    if (animation) animation.onfinish = () => onMode('minimized');
    else onMode('minimized');
  };
  const close = async (force = false) => {
    try {
      const ok = await request<boolean>(session, 'close', { force });
      if (ok === false) { setConfirming(true); await sync(); }
      else onMode('closed');
    } catch (e) { setNotice(describe(e)); }
  };
  const control = async (id: string, op: string) => {
    try { await request(session, 'control', { id, op }); await sync(); }
    catch (e) { setNotice(describe(e)); }
  };
  const queued = () => {
    void sync();
    list.current?.scrollTo(0, 0);
  };
  const running = jobs.filter(busy);
  const shown = !minimized && visible;
  const conflict = jobs.find(j => j.state === 'conflict');
  return (
    <div className="ft-shade" hidden={!shown} onKeyDown={e => {
      if (e.key === 'Escape') {
        if (confirming) setConfirming(false);
        else minimize();
      }
    }}>
      <div ref={dialog} role="dialog" aria-label="文件传输" className="ft-dialog" tabIndex={-1}>
        <header className="ft-header">
          <h2>文件传输</h2>
          <span>{machine}</span>
          <div className="ft-window-controls">
            <button onClick={minimize} title="最小化" aria-label="最小化">─</button>
            <button onClick={() => close()} title="关闭文件传输" aria-label="关闭文件传输">×</button>
          </div>
        </header>
        <div className="ft-columns">
          {[false, true].map((remote, i) => <Directory key={i} remote={remote} account={account}
            session={session} notice={setNotice} refresh={revision[i]} onQueued={queued} />)}
        </div>
        <div className="ft-summary">
          <strong>传输任务</strong>
          {running.length > 0 && <b>{running.length} 项进行中</b>}
          <span role="status" title={notice}>{notice || '右键文件复制，在目标目录右键粘贴（Ctrl+C / Ctrl+V）'}</span>
        </div>
        <div className="ft-jobs" ref={list}>
          {!jobs.length && <p>暂无传输任务</p>}
          {[...jobs].reverse().sort((a, b) => Number(b === conflict) - Number(a === conflict)).map(job => {
            const speed = job.bytes * 1000 / Math.max(1, Date.now() - (job.start ?? Date.now()));
            return <div className="ft-job" key={job.id} title={job.target}>
              <b className={job.upload ? 'ft-up' : 'ft-down'}>{job.upload ? '↑ 上传' : '↓ 下载'}</b>
              <span>{job.name}</span>
              {job.state === 'conflict' ? <>
                <span>目标已存在同名文件</span>
                <button onClick={() => control(job.id, 'overwrite')}>覆盖</button>
                <button onClick={() => control(job.id, 'rename')}>另存副本</button>
                <button onClick={() => control(job.id, 'skip')}>跳过</button>
              </> : <>
                {job.state === 'running' && <>
                  <progress value={job.bytes} max={job.size || 1} />
                  <small>{Math.floor(job.bytes * 100 / (job.size || 1))}% · {format(speed)}/s</small>
                </>}
                <span className={'ft-' + job.state} title={job.error}>{job.error || states[job.state]} · {format(job.size)}</span>
                {busy(job) && <button onClick={() => control(job.id, 'cancel')}>取消</button>}
                {job.state === 'failed' && !job.external && <button onClick={() => control(job.id, 'retry')}>重试</button>}
              </>}
            </div>;
          })}
        </div>
        {confirming && <div className="ft-confirm" role="alertdialog" aria-label="确认关闭">
          <div><strong>仍有文件正在传输</strong>
            <p>关闭文件传输会取消正在进行和排队的任务。</p>
            <button autoFocus onClick={minimize}>最小化并继续传输</button>
            <button className="ft-failed" onClick={() => close(true)}>取消传输并关闭</button>
          </div>
        </div>}
      </div>
    </div>
  );
}
