import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import type { LiveChat, SshChats } from './useSshChats';
import { TransferIcon, type Indicator, type Display } from './FileTransfer';
import { animateDock } from './animateDock';

interface Props {
  tabId: string;
  session?: string;
  visible: boolean;
  files?: Display;
  indicator?: Indicator;
  openFiles: () => void;
  chats: SshChats;
  chat?: LiveChat;
}

interface Bounds { left: number; top: number; width: number; height: number }

function fit(rect: Bounds, area: HTMLElement): Bounds {
  const width = Math.min(area.clientWidth, Math.max(398, rect.width));
  const height = Math.min(area.clientHeight, Math.max(350, rect.height));
  return {
    width, height,
    left: Math.max(0, Math.min(rect.left, area.clientWidth - width)),
    top: Math.max(0, Math.min(rect.top, area.clientHeight - height)),
  };
}

export function TerminalTools({ tabId, session, visible, files, indicator, openFiles, chats, chat }: Props) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [bounds, setBounds] = useState<Bounds>();
  const [maximized, setMaximized] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const outlet = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const motion = useRef<Animation>();
  const previous = useRef<DOMRect>();
  const drag = useRef<{ x: number; y: number; rect: Bounds; resize: boolean }>();
  const id = chat?.session.id;
  const { patch, forget } = chats;
  const blocked = files === 'open';
  const shown = visible && chat?.display === 'open';
  const activity = chat?.activity;
  const status = activity === 'approval' ? '等待命令确认' : activity === 'running' ? '正在执行' : '';
  const state = status ? activity : chat && chat.display !== 'closed' ? 'idle' : '';

  // A reconnect replaces the terminal binding. Only an unsent draft expires with it.
  const draftTerminalId = chat?.draftTerminalId;
  useLayoutEffect(() => {
    if (id && session && draftTerminalId && session !== draftTerminalId && activity === 'idle') forget(id);
  }, [id, session, draftTerminalId, activity, forget]);

  useLayoutEffect(() => {
    if (!shown || !id || blocked) return;
    patch(id, { outlet: outlet.current! });
    return () => patch(id, { outlet: undefined });
  }, [shown, blocked, id, patch]);

  useLayoutEffect(() => {
    if (!shown) return;
    const box = panel.current!;
    const area = box.parentElement!;
    const observer = new ResizeObserver(() => setBounds(old => old && fit(old, area)));
    observer.observe(area);
    motion.current = animateDock(box, trigger.current, false);
    const frame = requestAnimationFrame(() => {
      if (!blocked) box.querySelector('textarea')?.focus({ preventScroll: true });
    });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      motion.current?.cancel();
      drag.current = undefined;
    };
  }, [shown]);

  useLayoutEffect(() => {
    const box = panel.current;
    const from = previous.current;
    previous.current = undefined;
    if (!box || !from || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const to = box.getBoundingClientRect();
    motion.current = box.animate([
      { transformOrigin: 'top left', transform: `translate(${from.x-to.x}px, ${from.y-to.y}px) scale(${from.width/to.width}, ${from.height/to.height})` },
      { transformOrigin: 'top left', transform: 'none' },
    ], { duration: 200, easing: 'ease-out' });
  }, [maximized]);

  function maximize() {
    motion.current?.cancel();
    previous.current = panel.current?.getBoundingClientRect();
    setMaximized(old => !old);
  }

  function hide(display: 'minimized' | 'closed') {
    if (!id) return;
    motion.current?.cancel();
    const animation = animateDock(panel.current, trigger.current, true);
    const finish = () => {
      patch(id, { display });
      const terminal = panel.current?.closest('.terminal-page');
      terminal?.querySelector<HTMLTextAreaElement>('.terminal-pane:not([hidden]) .xterm-helper-textarea')?.focus({ preventScroll: true });
    };
    motion.current = animation;
    if (animation) animation.onfinish = finish;
    else finish();
  }

  async function toggle() {
    setError('');
    if (shown) return hide('minimized');
    if (id) return patch(id, { display: 'open' });
    if (!session || loading) return;
    setLoading(true);
    try {
      await chats.create(tabId, session);
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法创建 AI 对话');
    } finally {
      setLoading(false);
    }
  }

  function start(event: PointerEvent<HTMLElement>, resize: boolean) {
    if (maximized || event.button !== 0 || (event.target as Element).closest('button')) return;
    const box = panel.current!;
    motion.current?.cancel();
    const rect = { left: box.offsetLeft, top: box.offsetTop, width: box.offsetWidth, height: box.offsetHeight };
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, y: event.clientY, rect, resize };
    event.preventDefault();
  }

  function move(event: PointerEvent<HTMLElement>) {
    if (!drag.current || !panel.current) return;
    const { x, y, rect, resize } = drag.current;
    const area = panel.current.parentElement!;
    const dx = event.clientX - x;
    const dy = event.clientY - y;
    if (resize) {
      const width = Math.min(rect.width + rect.left, Math.max(398, rect.width - dx));
      const height = Math.min(rect.height + rect.top, Math.max(350, rect.height - dy));
      setBounds(fit({ left: rect.left + rect.width - width, top: rect.top + rect.height - height, width, height }, area));
    } else {
      setBounds(fit({ ...rect, left: rect.left + dx, top: rect.top + dy }, area));
    }
  }

  return (
    <div className="terminal-tools" hidden={!visible} ref={node => { node?.toggleAttribute('inert', blocked); }}>
      {error && <span className="terminal-tool-error" role="alert" title={error}>{error}</span>}
      <button id={'files-' + session} type="button" title="文件传输" disabled={!session}
        className={'ft-trigger ' + (files ? indicator?.state || 'idle' : '')} onClick={openFiles}>
        <TransferIcon indicator={indicator} />文件传输
      </button>
      <button type="button" ref={trigger} title={status || 'AI 对话'} aria-label="AI 对话" aria-expanded={!!shown}
        className={'ssh-ai-trigger ' + state} disabled={loading || (!id && !session)} onClick={toggle}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
          <path d="M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-8l-6 4v-4.8a3 3 0 0 1-1-2.2V7a3 3 0 0 1 3-3Z" />
          <path strokeLinecap="round" d="M8 9h8M8 13h5"/>
        </svg>
        {loading ? '正在打开…' : 'AI 对话'}
      </button>
      {shown && (
        <div className="ssh-chat-area">
          <section className={'ssh-chat-window' + (maximized ? ' maximized' : '')}
            aria-label="SSH AI 对话" ref={panel} style={maximized ? undefined : bounds}
            onPointerMove={move} onLostPointerCapture={() => { drag.current = undefined; }}>
            <div className="ssh-chat-title" onPointerDown={e => start(e, false)}
              onDoubleClick={e => { if (!(e.target as Element).closest('button')) maximize(); }}>
              <strong>AI 对话</strong>
              <span className={'ssh-chat-state ' + activity}>{status}</span>
              <button type="button" title="最小化" aria-label="最小化 AI 对话" onClick={() => hide('minimized')}>
                <svg width="12" height="12" aria-hidden="true"><path d="M1 7h10" stroke="currentColor"/></svg>
              </button>
              <button type="button" title={maximized ? '还原' : '最大化'} aria-label={maximized ? '还原 AI 对话' : '最大化 AI 对话'} onClick={maximize}>
                <svg width="14" height="14" fill="none" stroke="currentColor" aria-hidden="true">
                  {maximized ? <path d="M4 4V1.5h8.5V10H10M1.5 4H10v8.5H1.5z"/> : <rect x="2" y="2" width="10" height="10"/>}
                </svg>
              </button>
              <button type="button" title="关闭" aria-label="关闭 AI 对话" onClick={() => hide('closed')}>×</button>
            </div>
            <div className="ssh-chat-body" ref={outlet} />
            {!maximized && <div className="ssh-chat-resize" title="拖动调整大小" onPointerDown={e => start(e, true)} />}
          </section>
        </div>
      )}
    </div>
  );
}
