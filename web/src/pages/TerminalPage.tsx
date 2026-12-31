import { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import './terminal.css';
import { TerminalTools } from './TerminalTools';
import type { SshChats } from './useSshChats';
import { FileTransfer, type Indicator, type Display } from './FileTransfer';
import { attachEditorHistory } from './editorHistory';
import { api } from '../api';
import { Modal } from '../components/Modal';
import type { Machine } from '../types';
import { machineLabel } from '../machineLabel';

interface Tab {
  id: string;
  machine: Machine;
  ip: string;
  session?: string;
  files?: Display;
  indicator?: Indicator;
}

function TerminalPane({ tab, visible, onReady, onExit, blocked }: {
  tab: Tab;
  visible: boolean;
  blocked: boolean;
  onReady: (id: string, ip: string, session?: string) => void;
  onExit: (id: string) => void;
}) {
  const screen = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState('正在连接…');
  const [disconnected, setDisconnected] = useState(false);
  const [clipboardError, setClipboardError] = useState('');
  const { machine, id } = tab;

  useEffect(() => {
    const element = screen.current!;
    const term = new Terminal({
      cursorBlink: true, fontSize: 14, lineHeight: 1.18, scrollback: 10000,
      fontFamily: 'Consolas, "Microsoft YaHei", monospace',
      theme: { background: '#0b1018', foreground: '#dce5f2', cursor: '#edf4ff', selectionBackground: '#344e79' },
      disableStdin: true,
    });
    terminal.current = term;
    const fit = new FitAddon();
    term.loadAddon(fit);
    // A PTY can echo the secondary device attributes reply back to xterm.
    // Only the single-parameter query should produce another reply.
    term.parser.registerCsiHandler({ prefix: '>', final: 'c' }, (params) => params.length > 1);
    term.open(element);
    const resize = () => {
      if (element.clientWidth && element.clientHeight) fit.fit();
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    const history = attachEditorHistory(term, element);
    const ws = new WebSocket(new URL('/api/terminal', location.href).href.replace(/^http/, 'ws'));
    ws.binaryType = 'arraybuffer';
    let disposed = false;
    let reason = '连接已断开';
    setStatus('正在连接…');
    setDisconnected(false);
    setClipboardError('');
    ws.onopen = () => {
      ws.send(JSON.stringify({
        type: 'open', machineId: machine.id, host: machine.host, port: machine.port,
        credentialId: machine.credentialSshId, account: machine.sshAccount,
        rows: term.rows, cols: term.cols,
      }));
    };
    ws.onmessage = ({ data }) => {
      if (disposed) return;
      if (typeof data !== 'string') {
        history.write(new Uint8Array(data));
        return;
      }
      const message = JSON.parse(data);
      if (message.type === 'ready') {
        term.options.disableStdin = false;
        onReady(id, message.ip || machine.host, message.sessionId);
        setStatus('');
        if (element.clientWidth) term.focus();
      } else if (message.type === 'exited') {
        ws.onclose = null;
        onExit(id);
      } else if (message.type === 'closed') {
        reason = message.message;
      }
    };
    ws.onclose = () => {
      if (disposed) return;
      term.options.disableStdin = true;
      setStatus(reason);
      onReady(id, machine.host);
      setDisconnected(true);
    };
    term.onResize(({ rows, cols }) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'resize', rows, cols }));
    });
    const encoder = new TextEncoder();
    const send = (bytes: Uint8Array) => {
      if (ws.readyState !== WebSocket.OPEN || term.options.disableStdin) return;
      for (let offset = 0; offset < bytes.length; offset += 65536) {
        ws.send(bytes.subarray(offset, offset + 65536));
      }
    };
    term.onData((input) => send(encoder.encode(input)));
    term.onBinary((input) => send(Uint8Array.from(input, (char) => char.charCodeAt(0))));

    let selecting = false;
    const startSelection = (event: MouseEvent) => { selecting = event.button === 0; };
    const copy = async () => {
      if (!selecting) return;
      selecting = false;
      const text = history.selection() ?? term.getSelection();
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        setClipboardError('');
      } catch {
        setClipboardError('复制失败，请允许访问剪贴板');
      }
    };
    const paste = (text: string) => {
      if (disposed || term.options.disableStdin || !element.clientWidth) return;
      setClipboardError('');
      term.focus();
      if (!history.reviewing()) term.paste(text);
    };
    const pasteDesktop = (event: Event) => paste((event as CustomEvent<string>).detail);
    const pasteBrowser = async (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      try {
        paste(await navigator.clipboard.readText());
      } catch {
        setClipboardError('无法读取剪贴板，请使用 Ctrl+V 粘贴');
      }
    };
    element.addEventListener('mousedown', startSelection, true);
    document.addEventListener('mouseup', copy);
    element.addEventListener('terminal-paste', pasteDesktop);
    element.addEventListener('contextmenu', pasteBrowser, true);
    return () => {
      disposed = true;
      observer.disconnect();
      document.removeEventListener('mouseup', copy);
      element.removeEventListener('mousedown', startSelection, true);
      element.removeEventListener('terminal-paste', pasteDesktop);
      element.removeEventListener('contextmenu', pasteBrowser, true);
      ws.close();
      history.dispose();
      term.dispose();
      terminal.current = null;
    };
  }, [machine, id, attempt, onReady, onExit]);

  useEffect(() => {
    if (visible && !blocked) terminal.current?.focus();
  }, [visible, blocked]);

  return (
    <section className="terminal-pane" hidden={!visible} ref={node => { node?.toggleAttribute('inert', blocked); }}>
      <div ref={screen} className="terminal-screen" />
      {(status || clipboardError) && (
        <div className="terminal-notice" role="status">
          {status || clipboardError}
          {disconnected && <button className="btn small primary" onClick={() => setAttempt((n) => n + 1)}>重新连接</button>}
          {!status && clipboardError && <button className="icon-btn" onClick={() => setClipboardError('')}>×</button>}
        </div>
      )}
    </section>
  );
}

function ConnectionPicker({ onOpen, onClose, onManage }: {
  onOpen: (machine: Machine) => void;
  onClose: () => void;
  onManage: () => void;
}) {
  const [machines, setMachines] = useState<Machine[]>();
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    api<Machine[]>('/api/machines', { signal: controller.signal })
      .then(setMachines)
      .catch((err) => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, []);
  const visible = machines?.filter((m) =>
    [m.name, m.host, ...(m.tags ?? [])].some((s) => s.toLowerCase().includes(query.trim().toLowerCase())),
  );
  return (
    <Modal title="SSH 连接 · 选择机器" onClose={onClose}
      footer={<button className="btn ghost small" onClick={onManage}>管理机器</button>}>
      <input className="ssh-search" type="search" autoFocus placeholder="搜索主机名、地址或标签"
        aria-label="搜索机器" value={query} onChange={(e) => setQuery(e.target.value)} />
      <div className="ssh-choices">
        {error ? <p className="banner error">{error}</p> : !visible ? <p>正在加载机器…</p> :
          !visible.length && <p className="muted">没有匹配的机器</p>}
        {visible?.map((m) => (
          <button key={m.id} className="ssh-choice" disabled={!m.sshAccount} onClick={() => onOpen(m)}>
            <span><strong>{machineLabel(m.name, m.host)}</strong></span>
            <span className="muted">{m.sshAccount || '请在机器编辑页配置 SSH 连接账号'}</span>
          </button>
        ))}
      </div>
    </Modal>
  );
}

export default function TerminalPage({ active, onManage, chats }: { active: boolean; onManage: () => void; chats: SshChats }) {
  const { detach } = chats;
  const [{ tabs, current }, setSessions] = useState<{ tabs: Tab[]; current: string }>({ tabs: [], current: '' });
  const [picking, setPicking] = useState(false);
  const selected = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (active) selected.current?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    else setPicking(false);
  }, [active, current]);

  const open = (machine: Machine) => {
    const id = crypto.randomUUID();
    setSessions(({ tabs }) => ({ tabs: [...tabs, { id, machine, ip: machine.host }], current: id }));
    setPicking(false);
  };
  const onReady = useCallback((id: string, ip: string, session?: string) => {
    setSessions(({ tabs, current }) => ({
      tabs: tabs.map((item) => item.id === id ? { ...item, ip, session, files: undefined, indicator: undefined } : item),
      current,
    }));
  }, []);
  const update = useCallback((id: string, patch: Partial<Tab>, select = false) => {
    setSessions(state => ({
      tabs: state.tabs.map(tab => tab.id === id ? { ...tab, ...patch } : tab),
      current: select ? id : state.current,
    }));
  }, []);
  const indicator = useCallback((session: string, icon: Indicator) => {
    setSessions(state => ({
      ...state, tabs: state.tabs.map(tab => tab.session === session && tab.files ? { ...tab, indicator: icon } : tab),
    }));
  }, []);
  const modal = tabs.find(t => t.id === current)?.files === 'open';
  const close = useCallback((id: string) => {
    detach(id);
    setSessions((state) => {
      const index = state.tabs.findIndex((tab) => tab.id === id);
      if (index < 0) return state;
      const remaining = state.tabs.filter((tab) => tab.id !== id);
      const neighbor = remaining[index] ?? remaining[index - 1];
      return {
        tabs: remaining,
        current: state.current === id ? neighbor?.id ?? '' : state.current,
      };
    });
  }, [detach]);

  return (
    <div className="terminal-page">
      {tabs.length === 0 ? (
        <div className="chat-home">
          <button className="btn primary home-new-conversation" onClick={() => setPicking(true)}>＋ 新建 SSH 连接</button>
        </div>
      ) : (
        <div className="terminal-bar" ref={node => { node?.toggleAttribute('inert', modal); }}>
          <div className="terminal-tabs">
            {tabs.map((tab) => (
              <div key={tab.id} ref={current === tab.id ? selected : undefined}
                className={'terminal-tab' + (current === tab.id ? ' selected' : '')}>
                <button className="terminal-label" aria-pressed={current === tab.id}
                  title={machineLabel(tab.machine.name, tab.ip) + ' · ' + tab.machine.sshAccount} onClick={() => setSessions((state) => ({ ...state, current: tab.id }))}>
                  {machineLabel(tab.machine.name, tab.ip)}
                </button>
                <button title="复制连接" aria-label="复制连接" onClick={() => open(tab.machine)}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                    <rect x="8" y="8" width="12" height="13" rx="2" />
                    <path d="M5 16H4a1 1 0 0 1-1-1V5a2 2 0 0 1 2-2h10a1 1 0 0 1 1 1v2" />
                  </svg>
                </button>
                <button className="terminal-close" title="关闭连接" aria-label="关闭连接" onClick={async () => {
                  if (tab.session && tab.files && await window.sshFiles?.request(tab.session, 'close', {}) === false) {
                    if (!window.confirm('仍有文件正在传输。取消任务并关闭此 SSH 连接？')) return;
                    await window.sshFiles?.request(tab.session, 'close', { force: true });
                  }
                  close(tab.id);
                }}>×</button>
              </div>
            ))}
          </div>
          <button className="terminal-add" aria-label="新建 SSH 连接" title="新建 SSH 连接" onClick={() => setPicking(true)}>＋</button>
        </div>
      )}
      {tabs.map((tab) => (
        <TerminalPane key={tab.id} tab={tab} visible={active && current === tab.id} onReady={onReady} onExit={close} blocked={modal} />
      ))}
      {tabs.map(tab => (
        <TerminalTools key={tab.id} tabId={tab.id} session={tab.session} visible={active && current === tab.id}
          files={tab.files} indicator={tab.indicator} openFiles={() => update(tab.id, { files: 'open' })}
          chats={chats} chat={chats.entries.find(entry => entry.tabId === tab.id)} />
      ))}
      {tabs.map(tab => tab.session && tab.files && (
        <FileTransfer key={tab.session} session={tab.session} machine={machineLabel(tab.machine.name, tab.ip)}
          account={tab.machine.sshAccount || ''} visible={active && current === tab.id} minimized={tab.files === 'minimized'}
          onMode={mode => update(tab.id, mode === 'closed' ? { files: undefined, indicator: undefined } : { files: mode })}
          onIndicator={indicator} />
      ))}
      {picking && <ConnectionPicker onOpen={open} onClose={() => setPicking(false)}
        onManage={() => { setPicking(false); onManage(); }} />}
    </div>
  );
}
