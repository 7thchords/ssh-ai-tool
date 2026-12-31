import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { SessionRecord, Turn } from '../types';

export type Activity = 'idle' | 'running' | 'approval';
export type ChatDisplay = 'open' | 'minimized' | 'closed';

export interface LiveChat {
  tabId?: string;
  draftTerminalId?: string;
  session: SessionRecord;
  turns: Turn[];
  activity: Activity;
  display: ChatDisplay;
  outlet?: HTMLDivElement;
}

export type SshChats = ReturnType<typeof useSshChats>;

// A live session owns one ChatPage, even when moving between the dock and history.
export function useSshChats() {
  const [entries, setEntries] = useState<LiveChat[]>([]);
  const [historyId, select] = useState<string>();
  const [revision, setRevision] = useState(0);
  const pending = useRef(new Map<string, AbortController>());
  const refresh = useCallback(() => setRevision(n => n + 1), []);
  const patch = useCallback((id: string, update: Partial<LiveChat>) => {
    setEntries(old => old.map(chat => chat.session.id === id ? { ...chat, ...update } : chat));
  }, []);

  const create = useCallback(async (tabId: string, terminalId: string) => {
    if (pending.current.has(tabId)) return;
    const controller = new AbortController();
    pending.current.set(tabId, controller);
    try {
      const data = await api<{ session: SessionRecord; turns: Turn[] }>(
        '/api/terminal/' + terminalId + '/chat', { method: 'POST', body: '{}', signal: controller.signal },
      );
      if (!controller.signal.aborted) {
        const draftTerminalId = data.turns.length ? undefined : terminalId;
        setEntries(old => [...old, { ...data, tabId, draftTerminalId, activity: 'idle', display: 'open' }]);
      }
    } finally {
      pending.current.delete(tabId);
    }
  }, []);

  const detach = useCallback((tabId: string) => {
    pending.current.get(tabId)?.abort();
    setEntries(old => old.map(chat => chat.tabId === tabId
      ? { ...chat, tabId: undefined, outlet: undefined, display: 'closed' }
      : chat));
  }, []);

  // Release before another click can select a stale history entry.
  // SSH exit must not abort a separate AI run or discard a pending approval.
  useLayoutEffect(() => {
    const keep = (chat: LiveChat) => chat.tabId || chat.activity !== 'idle' || chat.session.id === historyId;
    if (entries.some(chat => !keep(chat))) setEntries(old => old.filter(keep));
  }, [entries, historyId]);

  const forget = (id: string) => {
    setEntries(old => old.filter(chat => chat.session.id !== id));
    if (historyId === id) select(undefined);
  };

  return { entries, historyId, select, revision, refresh, create, patch, detach, forget };
}
