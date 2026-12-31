import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { LiveChat, SshChats } from './useSshChats';
import { MachinePicker } from '../components/MachinePicker';
import { ConversationList } from '../components/ConversationList';
import type { ReactNode } from 'react';
import { api, ApiError, streamChatRequest } from '../api';
import { Modal } from '../components/Modal';
import { MarkdownContent } from '../components/MarkdownContent';
import { appendDictation, useVoiceInput } from '../voice/useVoiceInput';
import { VoiceButton, VoiceFeedback } from '../voice/VoiceControl';
import { orderedSelectedIds, toggleTurnSelection } from '../selection';
import type { IssueSummary, Machine, Mode, PermissionMode, Provider, SessionRecord, TargetInfo, Turn } from '../types';

import { CopyMessage, MessageClock, MessageTime } from '../components/MessageTime';
import { machineLabel } from '../machineLabel';
import { roundSummary, type RoundStatus } from '../roundSummary';

type ToolStatus = 'waiting' | 'running' | 'ok' | 'error' | 'denied' | 'stopped';

function targetLabel(target: TargetInfo) {
  return machineLabel(target.name, target.host) + ' · ' + target.account + ' · 端口 ' + target.port;
}

type ItemMeta = {
  targets?: TargetInfo[];
  runId?: string;
  sessionId?: string;
  historical?: boolean;
  interrupted?: boolean;
  permission?: PermissionMode;
};

type Item =
  | ({
      kind: 'user';
      id: string;
      content: string;
      mode: Mode;
      startedAt: string;
      endedAt?: string;
      roundStatus?: RoundStatus;
      missing?: string[];
    } & ItemMeta)
  | ({ kind: 'assistant'; id: string; content: string; streaming: boolean; final?: boolean } & ItemMeta)
  | ({
      kind: 'tool';
      target?: TargetInfo;
      id: string;
      tool: string;
      command: string;
      risk: string;
      action: string;
      status: ToolStatus;
      approval?: { id: string; status: 'pending' | 'approved' | 'denied' };
    } & ItemMeta)
  | ({ kind: 'error'; id: string; content: string } & ItemMeta);

const uid = () => crypto.randomUUID();

const EXAMPLES = [
  '看看这台机器的 nginx 为什么启动失败，定位根本原因',
  '磁盘是不是快满了？哪些目录占用最大？',
  '检查最近的 SSH 登录失败记录，有没有异常来源',
  '这台机器的内存和负载正常吗？有没有可疑进程',
];

function statusLabel(status: ToolStatus): string {
  switch (status) {
    case 'waiting':
      return '待确认';
    case 'running':
      return '执行中';
    case 'ok':
      return '成功';
    case 'error':
      return '失败';
    case 'denied':
      return '已拒绝';
    case 'stopped':
      return '已停止';
  }
}

type ToolItem = Extract<Item, { kind: 'tool' }>;

function CommandRow({
  item,
  onDecide,
}: {
  item: ToolItem;
  onDecide: (approvalId: string, approved: boolean) => void;
}) {
  const { target, approval } = item;
  return (
    <div className="thought-command">
      <div className="thought-line">
        {target && (
          <span className="thought-machine" title={targetLabel(target)}>{machineLabel(target.name, target.host)}</span>
        )}
        <code>{item.tool === 'lookup_history' ? '查询历史：' : ''}{item.command}</code>
        <span className={'badge status-' + item.status}>{statusLabel(item.status)}</span>
      </div>
      {approval?.status === 'pending' && (
        <div className="tool-approval">
          <span className={'badge risk-' + item.risk}>需要确认 · {item.risk}</span>
          {target && <strong className="target-detail">{targetLabel(target)}</strong>}
          <div className="approval-actions">
            <button type="button" className="btn primary small" onClick={() => onDecide(approval.id, true)}>允许</button>
            <button type="button" className="btn ghost small" onClick={() => onDecide(approval.id, false)}>拒绝</button>
          </div>
        </div>
      )}
    </div>
  );
}

type AssistantItem = Extract<Item, { kind: 'assistant' }>;
type ErrorItem = Extract<Item, { kind: 'error' }>;

interface SelectionView {
  selected: Set<string>;
  selectable: Set<string>;
  onToggle: (runId: string) => void;
}

function MessageRow({
  item,
  onDecide,
  selection,
}: {
  item: Item;
  onDecide: (approvalId: string, approved: boolean) => void;
  selection?: SelectionView;
}) {
  if (item.kind === 'user') {
    const modeLabel =
      item.mode === 'ro'
        ? '只读'
        : item.permission === 'full'
          ? '读写 · 完全权限'
          : item.permission === 'manual'
            ? '读写 · 手动模式'
            : '读写';
    return (
      <div className="msg user">
        <div className="msg-meta">
          <span>你</span>
          {item.targets?.length ? <span title={item.targets.map(targetLabel).join('\n')}>
            {item.targets.length === 1 ? machineLabel(item.targets[0].name, item.targets[0].host) : `已选 ${item.targets.length} 台`}
          </span> : null}
          <span className={`badge ${item.mode === 'rw' ? 'risk-L2' : 'risk-L0'}`}>
            {modeLabel}
          </span>
          {item.historical ? <span className="badge soft">历史</span> : null}
        </div>
        <div className="msg-body">{item.content}</div>
        <div className="msg-meta question-footer">
          <MessageTime at={item.startedAt} label="发送时间" />
          <CopyMessage text={item.content} />
        </div>
      </div>
    );
  }

  if (item.kind === 'assistant') {
    const runId = item.runId;
    const selectable = runId ? Boolean(selection?.selectable.has(runId)) : false;
    return (
      <div className="msg assistant">
        <div className="msg-meta">
          {selection && runId && item.final === true ? (
            <input
              type="checkbox"
              className="turn-check"
              checked={selection.selected.has(runId)}
              disabled={!selectable}
              onChange={() => selection.onToggle(runId)}
              title="选择这条 AI 回答，连同它之前执行的命令和结果"
            />
          ) : null}
          <span>助手</span>
          {item.historical ? <span className="badge soft">历史</span> : null}
          {item.interrupted ? <span className="badge warn-soft">已停止</span> : null}
          {item.streaming ? <span className="streaming-dot" /> : null}
        </div>
        <div className="msg-body">
          {item.content ? <MarkdownContent content={item.content} /> : item.streaming ? '思考中…' : ''}
        </div>
      </div>
    );
  }

  if (item.kind === 'tool') {
    return <CommandRow item={item} onDecide={onDecide} />;
  }

  return (
    <div className="banner error">
      <span>{item.content}</span>
    </div>
  );
}

function ThinkingGroup({
  items,
  active,
  onDecide,
}: {
  items: Item[];
  active: boolean;
  onDecide: (approvalId: string, approved: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const pending = items.some((item) => item.kind === 'tool' && item.approval?.status === 'pending');

  useEffect(() => {
    if (pending) setOpen(true);
  }, [pending]);

  const tools = items.filter((item): item is ToolItem => item.kind === 'tool');
  const running =
    tools.some((tool) => tool.status === 'running' || tool.status === 'waiting') ||
    (active && tools.length === 0);
  const failed = tools.some(tool => tool.status === 'error' || tool.status === 'denied' || tool.status === 'stopped');

  return (
    <div className="thinking">
      <button type="button" className="thinking-head" onClick={() => setOpen((value) => !value)} aria-expanded={open}>
        <span className="tool-chevron">{open ? '▾' : '▸'}</span>
        <span className="thinking-title">思考过程</span>
        {tools.length > 0 ? <span className="thinking-meta">{tools.length} 条命令</span> : null}
        <span className="thinking-status">
          {pending ? (
            <span className="thought-pending">等待确认</span>
          ) : running ? (
            <span className="thinking-running">
              <span className="streaming-dot" />
              执行中
            </span>
          ) : (
            <span className={failed ? 'thought-failed' : undefined}>{failed ? '有未成功的调用' : '步骤已结束'}</span>
          )}
        </span>
      </button>

      {open ? (
        <div className="thinking-body">
          {items.map((item) => (
            <MessageRow key={item.id} item={item} onDecide={onDecide} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function renderConversation(
  items: Item[],
  onDecide: (approvalId: string, approved: boolean) => void,
  selection?: SelectionView,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  let index = 0;

  while (index < items.length) {
    const item = items[index];

    if (item.kind !== 'user') {
      nodes.push(<MessageRow key={item.id} item={item} onDecide={onDecide} selection={selection} />);
      index += 1;
      continue;
    }

    nodes.push(<MessageRow key={item.id} item={item} onDecide={onDecide} selection={selection} />);

    const segment: Item[] = [];
    let next = index + 1;
    while (next < items.length && items[next].kind !== 'user') {
      segment.push(items[next]);
      next += 1;
    }

    const finals = segment.filter((entry): entry is AssistantItem => entry.kind === 'assistant' && entry.final === true);
    const errors = segment.filter((entry): entry is ErrorItem => entry.kind === 'error');
    const thinking = segment.filter(
      (entry) => entry.kind !== 'error' && !(entry.kind === 'assistant' && entry.final === true),
    );

    if (thinking.length > 0) {
      nodes.push(
        <ThinkingGroup
          key={`thinking-${item.id}`}
          items={thinking}
          active={!item.roundStatus && finals.length === 0 && errors.length === 0}
          onDecide={onDecide}
        />,
      );
    }

    for (const entry of finals) {
      nodes.push(<MessageRow key={entry.id} item={entry} onDecide={onDecide} selection={selection} />);
    }
    for (const entry of errors) {
      nodes.push(<MessageRow key={entry.id} item={entry} onDecide={onDecide} />);
    }

    const tools = segment.filter((entry): entry is ToolItem => entry.kind === 'tool');
    const status = item.roundStatus;
    const waiting = tools.some(tool => tool.approval?.status === 'pending');
    const executing = tools.some(tool => tool.status === 'running' ||
      (tool.approval?.status === 'approved' && tool.status === 'waiting'));
    const streaming = segment.some(entry => entry.kind === 'assistant' && entry.streaming);
    let label = '正在等待模型回复';
    if (status) {
      label = roundSummary(status, tools, item.missing);
    } else if (errors.length) label = '本轮出错';
    else if (waiting) label = '等待你确认';
    else if (executing) label = '正在执行命令';
    else if (streaming) label = '正在生成回复';
    else if (finals.length) label = '正在收尾';

    nodes.push(
      <div key={item.id + '-status-line'} className="msg-meta round-summary" role="status">
        {!status && !errors.length && <span className="streaming-dot" aria-hidden="true" />}
        <span title={item.missing?.join('；')}>{label}</span>
        {status && <MessageTime at={item.endedAt} label="回复结束时间" />}
      </div>,
    );

    index = next;
  }

  return nodes;
}

function turnToItems(turn: Turn): Item[] {
  const items: Item[] = [
    {
      kind: 'user',
      id: `${turn.id}-user`,
      content: turn.userText,
      roundStatus: turn.status,
      missing: turn.missing,
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
      targets: turn.targets,
      mode: turn.mode,
      permission: turn.permission,
      runId: turn.id,
      sessionId: turn.sessionId,
      historical: true,
    },
  ];

  turn.events.forEach((event, index) => {
    if (event.type === 'tool') {
      const denied = event.approved === false && (event.exitCode === null || event.exitCode === undefined);
      items.push({
        kind: 'tool',
        id: event.id,
        target: event.target,
        tool: event.tool,
        command: event.command,
        risk: event.risk,
        action: denied ? 'deny' : 'allow',
        status: denied ? 'denied' : event.exitCode === 0 ? 'ok' : 'error',
        runId: turn.id,
        sessionId: turn.sessionId,
        historical: true,
      });
    } else if (event.type === 'assistant') {
      items.push({
        kind: 'assistant',
        id: `${turn.id}-assistant-${index}`,
        content: event.content,
        streaming: false,
        final: true,
        runId: turn.id,
        sessionId: turn.sessionId,
        historical: true,
      });
    }
  });

  if (turn.status !== 'done' && turn.status !== 'running') {
    items.push({
      kind: 'error',
      id: turn.id + '-status',
      content: turn.status === 'error' ? turn.error || '任务执行失败' : '任务已停止或中断',
    });
  }
  return items;
}

export default function ChatPage({
  chats,
  live,
  dock,
  sidebar,
  showIssues,
  active,
  onNavigate,
  onOpenIssue,
}: {
  active: boolean;
  chats: SshChats;
  live?: LiveChat;
  dock?: HTMLDivElement;
  sidebar: HTMLDivElement | null;
  showIssues: boolean;
  onNavigate: (view: 'chat' | 'machines' | 'credentials' | 'settings' | 'issues' | 'records') => void;
  onOpenIssue: (issueId: string) => void;
}) {
  const [machines, setMachines] = useState<Machine[]>([]);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [machineIds, setMachineIds] = useState<string[]>(live?.session.machineIds ?? []);
  const [sshTarget, setSshTarget] = useState(live?.session.sshTarget);
  const [picking, setPicking] = useState<'new' | 'edit' | null>(null);
  const [providerId, setProviderId] = useState(live?.session.providerId ?? '');
  const [mode, setMode] = useState<Mode>('ro');
  const [permission, setPermission] = useState<PermissionMode>('manual');
  const [items, setItems] = useState<Item[]>(() => live?.turns.flatMap(turnToItems) ?? []);
  const [input, setInput] = useState('');
  const voice = useVoiceInput();
  const [busy, setBusy] = useState(false);
  const [sessionId, setSessionId] = useState(live?.session.id);
  const [runId, setRunId] = useState<string | undefined>();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [error, setError] = useState('');
  const { revision, refresh: refreshHistory, patch } = chats;
  const activity = !busy ? 'idle' : items.some(item => item.kind === 'tool' && item.approval?.status === 'pending')
    ? 'approval' : 'running';
  const liveId = live?.session.id;
  useEffect(() => {
    if (liveId) patch(liveId, { activity });
  }, [liveId, activity, patch]);
  const [loading, setLoading] = useState(false);
  const drafts = useRef(new Map<string, string>());
  const [selected, setSelected] = useState<string[]>([]);
  const [summarizing, setSummarizing] = useState(false);
  const [shake, setShake] = useState(false);
  const [alreadyIssues, setAlreadyIssues] = useState<IssueSummary[]>([]);
  const [summaryNotice, setSummaryNotice] = useState<IssueSummary | null>(null);

  useEffect(() => {
    if (!active) {
      voice.cancel();
      setConfirmOpen(false);
    }
  }, [active]);

  const assistantIdRef = useRef<string | null>(null);
  const runIdRef = useRef<string | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const autoScrollRef = useRef(true);
  const streamSeqRef = useRef(0);
  const activeStreamRef = useRef<number | null>(null);

  const chosen = machines.filter((item) => machineIds.includes(item.id));
  const missing = chosen.length !== machineIds.length;
  const moved = sshTarget && chosen.some(m =>
    m.id !== sshTarget.machineId || m.host !== sshTarget.host || m.port !== sshTarget.port);
  const accountName = (item: Machine) => mode === 'ro' ? item.roAccount : item.rwAccount;
  const unconfigured = chosen.filter((item) => !accountName(item));
  const showChat = Boolean(sessionId) || machineIds.length > 0;
  const ready = chosen.length > 0 && !missing && !moved && unconfigured.length === 0;
  const scopeLabel = chosen.map((m) => machineLabel(m.name, m.host)).join('、');
  const provider = providers.find((item) => item.id === providerId);
  const hasStreamingOutput = items.some((item) => item.kind === 'assistant' && item.streaming);
  const changeBaseMode = (next: Mode) => {
    setMode(next);
    if (next === 'ro') setPermission('manual');
  };

  const selectableTurns = useMemo(() => {
    if (!showIssues) return [];
    const map = new Map<string, { id: string; sessionId: string; hasUser: boolean; hasAssistant: boolean }>();
    for (const item of items) {
      if (!item.runId || !item.sessionId) continue;
      const info = map.get(item.runId) ?? {
        id: item.runId,
        sessionId: item.sessionId,
        hasUser: false,
        hasAssistant: false,
      };
      if (item.kind === 'user') info.hasUser = true;
      if (
        item.kind === 'assistant' &&
        item.final === true &&
        !item.streaming &&
        !item.interrupted &&
        item.content.trim()
      ) {
        info.hasAssistant = true;
      }
      map.set(item.runId, info);
    }
    return [...map.values()].filter((item) => item.hasUser && item.hasAssistant);
  }, [items, showIssues]);

  const selectableIds = useMemo(() => new Set(selectableTurns.map((turn) => turn.id)), [selectableTurns]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);

  const refreshOptions = async (signal: AbortSignal) => {
    try {
      const [machineList, providerList] = await Promise.all([
        api<Machine[]>('/api/machines'),
        api<Provider[]>('/api/providers'),
      ]);
      if (signal.aborted) return;
      setMachines(machineList);
      setProviders(providerList);
      setProviderId((current) =>
        providerList.some((item) => item.id === current)
          ? current
          : providerList.find((item) => item.isDefault)?.id || providerList[0]?.id || '',
      );
    } catch (err) {
      if (!signal.aborted) setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void refreshOptions(controller.signal);
    return () => controller.abort();
  }, [active, sessionId]);

  useEffect(() => {
    setSelected((current) => {
      const next = current.filter((id) => selectableIds.has(id));
      return next.length === current.length ? current : next;
    });
  }, [selectableIds]);

  useEffect(() => {
    if (!autoScrollRef.current) return;
    const element = listRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [items, busy, active, dock]);

  const rememberDraft = () => {
    if (!sessionId) return;
    if (input) drafts.current.set(sessionId, input);
    else drafts.current.delete(sessionId);
  };

  const showConversation = (next?: SessionRecord, turns: Turn[] = [], ids?: string[]) => {
    voice.cancel();
    setInput(next ? drafts.current.get(next.id) ?? '' : '');
    chats.select(undefined);
    setSshTarget(next?.sshTarget);
    setSessionId(next?.id);
    setMachineIds(ids ?? next?.machineIds ?? (next?.machineId ? [next.machineId] : []));
    if (next) setProviderId(next.providerId);
    changeBaseMode('ro');
    setItems(turns.flatMap(turnToItems));
    autoScrollRef.current = true;
    sessionIdRef.current = next?.id ?? null;
    runIdRef.current = null;
    assistantIdRef.current = null;
    setRunId(undefined);
    setSelected([]);
    setSummaryNotice(null);
    setAlreadyIssues([]);
    setError('');
    onNavigate('chat');
  };

  const openConversation = async (target?: SessionRecord, discard = false) => {
    if (target && chats.entries.some(chat => chat.session.id === target.id)) {
      chats.select(target.id);
      onNavigate('chat');
      return;
    }
    if (busy || loading || confirmOpen || picking) return;
    if (!target) {
      if (discard) showConversation();
      else setPicking('new');
      return;
    }
    if (target.id === sessionId) {
      chats.select(undefined);
      onNavigate('chat');
      return;
    }
    setError('');
    setLoading(true);
    try {
      const detail = await api<{ session: SessionRecord; turns: Turn[] }>('/api/sessions/' + target.id);
      rememberDraft();
      showConversation(detail.session, detail.turns);
    } catch (err) {
      onNavigate('chat');
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const saveMachines = async (ids: string[], availableMachines: Machine[]) => {
    if (busy || loading || confirmOpen) throw new Error('请先结束当前任务');
    if (picking === 'new') {
      if (!ids.length) throw new Error('请至少选择一台机器');
      rememberDraft();
      setMachines(availableMachines);
      showConversation(undefined, [], ids);
      return;
    }
    setMachines(availableMachines);
    if (ids.length === machineIds.length && ids.every((id) => machineIds.includes(id))) return;
    if (sessionId) {
      await api('/api/sessions/' + sessionId + '/machines', {
        method: 'PUT', body: JSON.stringify({ machineIds: ids }),
      });
      refreshHistory();
    }
    setMachineIds(ids);
    changeBaseMode('ro');
    setError('');
  };

  const handleEvent = (event: string, data: any) => {
    switch (event) {
      case 'history_notice':
        setError(data.message);
        break;
      case 'meta':
        runIdRef.current = data.runId;
        sessionIdRef.current = data.sessionId;
        setSessionId(data.sessionId);
        if (liveId) patch(liveId, { draftTerminalId: undefined });
        refreshHistory();
        setRunId(data.runId);
        setItems((prev) => {
          let target = -1;
          for (let index = prev.length - 1; index >= 0; index -= 1) {
            const item = prev[index];
            if (item.kind === 'user' && !item.runId && !item.historical) {
              target = index;
              break;
            }
          }
          if (target < 0) return prev;
          return prev.map((item, index) =>
            index === target && item.kind === 'user' ? {
              ...item, runId: data.runId, sessionId: data.sessionId, targets: data.targets,
              startedAt: data.startedAt ?? item.startedAt,
            } : item,
          );
        });
        break;
      case 'token': {
        let id = assistantIdRef.current;
        if (!id) {
          id = uid();
          assistantIdRef.current = id;
          const created = id;
          setItems((prev) => [
            ...prev,
            {
              kind: 'assistant',
              id: created,
              content: '',
              streaming: true,
              final: true,
              runId: runIdRef.current ?? undefined,
              sessionId: sessionIdRef.current ?? undefined,
            },
          ]);
        }
        const target = id;
        setItems((prev) =>
          prev.map((item) =>
            item.kind === 'assistant' && item.id === target ? { ...item, content: item.content + data.text } : item,
          ),
        );
        break;
      }
      case 'tool_call': {
        assistantIdRef.current = null;
        setItems((prev) => {
          const settled = prev.map((item) =>
            item.kind === 'assistant' && item.streaming ? { ...item, streaming: false, final: false } : item,
          );
          return [
            ...settled,
            {
              kind: 'tool',
              id: data.id,
              target: data.target,
              tool: data.tool,
              command: data.command,
              risk: data.risk,
              action: data.action,
              status: data.action === 'approve' ? 'waiting' : 'running',
              runId: runIdRef.current ?? undefined,
              sessionId: sessionIdRef.current ?? undefined,
            },
          ];
        });
        break;
      }
      case 'approval_required':
        setItems((prev) => {
          let attached = false;
          return prev.map((item) => {
            if (!attached && item.kind === 'tool' && item.id === data.callId && item.action === 'approve' && !item.approval) {
              attached = true;
              return { ...item, approval: { id: data.id, status: 'pending' as const } };
            }
            return item;
          });
        });
        break;
      case 'approval_result':
        setItems((prev) =>
          prev.map((item) => {
            if (item.kind === 'tool' && item.approval && item.approval.id === data.id) {
              return { ...item, approval: { id: item.approval.id, status: data.approved ? 'approved' : 'denied' } };
            }
            return item;
          }),
        );
        break;
      case 'tool_result':
        setItems((prev) =>
          prev.map((item) =>
            item.kind === 'tool' && item.id === data.id
              ? {
                  ...item,
                  status: data.ok ? 'ok' : item.action === 'deny' || item.approval?.status === 'denied' ? 'denied' : 'error',
                }
              : item,
          ),
        );
        break;
      case 'final':
        assistantIdRef.current = null;
        if (data.missing?.length) {
          const runId = runIdRef.current;
          setItems(prev => prev.map(item => item.kind === 'user' && item.runId === runId
            ? { ...item, missing: data.missing } : item));
        }
        setItems((prev) => {
          const streaming = prev.find((item) => item.kind === 'assistant' && item.streaming);
          if (streaming && streaming.kind === 'assistant') {
            return prev.map((item) =>
              item === streaming ? { ...item, content: data.content || item.content, streaming: false, final: true } : item,
            );
          }
          return [
            ...prev,
            {
              kind: 'assistant',
              id: uid(),
              content: data.content,
              streaming: false,
              final: true,
              runId: runIdRef.current ?? undefined,
              sessionId: sessionIdRef.current ?? undefined,
            },
          ];
        });
        break;
      case 'error':
        assistantIdRef.current = null;
        setItems((prev) => [
          ...prev.map((item) => {
            if (item.kind === 'assistant' && item.streaming) {
              return {
                ...item,
                streaming: false,
                final: true,
                interrupted: true,
                content: item.content || '已停止当前任务。',
              };
            }
            if (item.kind === 'tool' && (item.status === 'running' || item.status === 'waiting')) {
              const approval =
                item.approval?.status === 'pending'
                  ? { ...item.approval, status: 'denied' as const }
                  : item.approval;
              return { ...item, status: 'stopped' as const, approval };
            }
            return item;
          }),
          { kind: 'error', id: uid(), content: data.message },
        ]);
        break;
      case 'done': {
        const endedAt = data.endedAt ?? new Date().toISOString();
        setItems(prev => prev.map(item =>
          item.kind === 'user' && item.runId === data.runId ? { ...item, roundStatus: data.status, endedAt } : item,
        ));
        setBusy(false);
        setRunId(undefined);
        break;
      }
      default:
        break;
    }
  };

  const requestSend = () => {
    if (voice.active || busy || loading) return;
    if (!ready || picking) {
      setError('请检查所选机器和对应的登录账号');
      return;
    }
    if (!provider) {
      setError('请先在模型设置里配置接口');
      return;
    }
    if (!input.trim()) return;
    setError('');
    if (mode === 'ro' || permission === 'full') {
      // 只读模式和完全权限不需要发送前确认
      void doSend();
      return;
    }
    setConfirmOpen(true);
  };

  const doSend = async () => {
    if (!ready || !provider || voice.active || busy || loading || picking) return;
    drafts.current.delete(sessionId ?? '');
    const text = input.trim();
    if (!text) return;
    setConfirmOpen(false);
    setInput('');
    setBusy(true);
    setError('');
    assistantIdRef.current = null;
    runIdRef.current = null;
    sessionIdRef.current = null;
    autoScrollRef.current = true;
    const userId = uid();
    const startedAt = new Date().toISOString();
    setItems((prev) => [...prev, { kind: 'user', id: userId, content: text, mode, permission, startedAt }]);

    const controller = new AbortController();
    abortRef.current = controller;
    const streamId = ++streamSeqRef.current;
    activeStreamRef.current = streamId;
    try {
      await streamChatRequest(
        {
          machineIds,
          providerId: provider.id,
          mode,
          permission,
          message: text,
          sessionId,
        },
        (event, data) => {
          if (activeStreamRef.current !== streamId) return;
          handleEvent(event, data);
        },
        controller.signal,
      );
    } catch (err) {
      if (activeStreamRef.current === streamId && (err as Error).name !== 'AbortError') {
        if (!runIdRef.current) setInput(text);
        handleEvent('error', { message: (err as Error).message });
      }
    } finally {
      if (activeStreamRef.current === streamId) {
        const endedAt = new Date().toISOString();
        setItems(prev => prev.map(item =>
          item.kind === 'user' && item.id === userId && !item.roundStatus
            ? { ...item, roundStatus: 'disconnected', endedAt } : item,
        ));
        activeStreamRef.current = null;
        abortRef.current = null;
        assistantIdRef.current = null;
        refreshHistory();
        setBusy(false);
      }
    }
  };

  const stop = async () => {
    const activeRun = runIdRef.current ?? runId ?? null;
    const activeSession = sessionIdRef.current ?? sessionId ?? null;
    activeStreamRef.current = null;
    abortRef.current?.abort();
    abortRef.current = null;
    assistantIdRef.current = null;
    runIdRef.current = null;
    setBusy(false);
    setRunId(undefined);
    setError('');
    refreshHistory();

    const endedAt = new Date().toISOString();
    setItems((prev) => {
      let hadStreaming = false;
      const lastUser = [...prev].reverse().find(item => item.kind === 'user' && !item.roundStatus);
      const next: Item[] = prev.map((item) => {
        if (item === lastUser && item.kind === 'user') return { ...item, roundStatus: 'cancelled', endedAt };
        if (item.kind === 'assistant' && item.streaming) {
          hadStreaming = true;
          return {
            ...item,
            streaming: false,
            final: true,
            interrupted: true,
            content: item.content || '已停止当前任务。',
          };
        }
        if (item.kind === 'tool') {
          const approval =
            item.approval?.status === 'pending'
              ? { ...item.approval, status: 'denied' as const }
              : item.approval;
          if (item.status === 'waiting' || item.status === 'running') {
            return {
              ...item,
              status: 'stopped',
              approval,
            };
          }
          return approval !== item.approval ? { ...item, approval } : item;
        }
        return item;
      });

      if (!hadStreaming) {
        next.push({
          kind: 'assistant',
          id: uid(),
          content: '已停止当前任务。',
          streaming: false,
          final: true,
          interrupted: true,
          runId: activeRun ?? undefined,
          sessionId: activeSession ?? undefined,
        });
      }
      return next;
    });

    if (activeRun) {
      void api(`/api/runs/${activeRun}/cancel`, { method: 'POST' }).catch(() => undefined);
    }
  };

  const decideApproval = useCallback(async (approvalId: string, approved: boolean) => {
    setItems((prev) =>
      prev.map((item) => {
        if (item.kind === 'tool' && item.approval && item.approval.id === approvalId) {
          return { ...item, approval: { id: approvalId, status: approved ? 'approved' : 'denied' } };
        }
        return item;
      }),
    );
    await api(`/api/approvals/${approvalId}`, {
      method: 'POST',
      body: JSON.stringify({ approved }),
    }).catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  const toggleTurn = useCallback((runId: string) => {
    const target = selectableTurns.find((turn) => turn.id === runId);
    if (!target) return;
    const result = toggleTurnSelection(selected, selectableTurns, target);
    if (result.error) setError(result.error);
    else setError('');
    setSelected(result.selected);
  }, [selected, selectableTurns]);

  const conversationNodes = useMemo(() => {
    if (loading) return null;
    return renderConversation(items, decideApproval, showIssues ? {
      selected: selectedSet,
      selectable: selectableIds,
      onToggle: toggleTurn,
    } : undefined);
  }, [loading, items, decideApproval, showIssues, selectedSet, selectableIds, toggleTurn]);

  const summarizeSelection = async () => {
    const ids = orderedSelectedIds(selected, selectableTurns);
    if (ids.length === 0) return;
    setSummarizing(true);
    setError('');
    try {
      const issue = await api<IssueSummary>('/api/issues/summarize', {
        method: 'POST',
        body: JSON.stringify({ runIds: ids }),
      });
      setSelected([]);
      setSummaryNotice(issue);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setShake(true);
        window.setTimeout(() => setShake(false), 800);
        setAlreadyIssues(Array.isArray(err.data?.issues) ? err.data.issues : []);
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setSummarizing(false);
    }
  };

  if (live && !active) return null;
  const content = (
    <div className="page chat-page">
      {sidebar && createPortal(
        <ConversationList live={chats.entries}
          current={chats.entries.find(chat => chat.outlet)?.session.id ?? chats.historyId ?? sessionId}
          locked={busy || loading || confirmOpen || !!picking} revision={revision}
          onReturn={!active ? () => { chats.select(undefined); onNavigate('chat'); } : undefined}
          onOpen={openConversation}
          onDelete={(id) => {
            drafts.current.delete(id);
            chats.forget(id);
            if (id === sessionId) void openConversation(undefined, true);
            else if (id === chats.historyId && !chats.entries.some(c => c.outlet)) onNavigate('chat');
          }} />,
        sidebar,
      )}
      {picking && createPortal(
        <MachinePicker key={picking} selected={picking === 'new' ? [] : machineIds}
          creating={picking === 'new'} requireSelection={picking === 'new' || !sessionId}
          onSave={saveMachines} onClose={() => setPicking(null)}
          onManage={() => { setPicking(null); onNavigate('machines'); }} />,
        document.body,
      )}

      {error ? (
        <div className="banner error">
          <span>{error}</span>
          <button className="icon-btn" onClick={() => setError('')}>×</button>
        </div>
      ) : null}

      {!showChat ? (
        <div className="chat-home">
          <div className="chat-empty-mark">›_</div>
          <h1>SSH AI运维平台</h1>
          {loading ? <p className="muted">正在加载对话…</p> : (
            <>
              <button className="btn primary home-new-conversation" disabled={!!picking}
                onClick={() => void openConversation()}>＋ 新对话</button>
              <p className="muted">选择机器，开始运维任务</p>
            </>
          )}
        </div>
      ) : <>
      <header className="chat-head">
        <div className="chat-head-left">
          {sshTarget ? (
            <span className="ssh-fixed-target" title={'SSH 对话 · 仅限 ' + sshTarget.host}>
              {scopeLabel || sshTarget.host}
            </span>
          ) : (
          <button className="btn scope-button" aria-label="增减机器" title={scopeLabel || '增减机器'}
            disabled={busy || loading || confirmOpen || voice.active} onClick={() => setPicking('edit')}>
            {chosen.length > 1 && <strong>{chosen.length} 台</strong>}
            <span>{scopeLabel || '未选择机器'}</span> <span>增减机器 ▾</span>
          </button>
          )}

          <div className="segmented" title="本次任务使用的模式">
            <button className={mode === 'ro' ? 'active' : ''} onClick={() => changeBaseMode('ro')} disabled={busy}>
              只读
            </button>
            <button
              className={mode === 'rw' ? 'active warning' : ''}
              onClick={() => changeBaseMode('rw')}
              disabled={busy}
            >
              读写
            </button>
          </div>

        </div>

        <div className="chat-head-right">
          {chosen.length > 0 ? (
            <span className={`account-chip ${mode === 'rw' ? 'warning' : ''}`}
              title={chosen.map((m) => machineLabel(m.name, m.host) + ' · ' + (accountName(m) || '未配置')).join('\n')}>
              {mode === 'ro' ? '只读' : '读写'} · {chosen.length === 1 ? accountName(chosen[0]) || '未配置账号' : chosen.length + ' 台机器'}
            </span>
          ) : null}
          {busy || hasStreamingOutput ? (
            <button className="btn danger small" onClick={stop}>
              停止
            </button>
          ) : null}
        </div>
      </header>

      {showIssues && summaryNotice ? (
        <div className="banner ok">
          <span>已生成问题汇总：{summaryNotice.summary.slice(0, 80)}{summaryNotice.summary.length > 80 ? '…' : ''}</span>
          <button className="btn small" onClick={() => onNavigate('issues')}>
            查看问题汇总
          </button>
          <button className="icon-btn" onClick={() => setSummaryNotice(null)}>
            ×
          </button>
        </div>
      ) : null}

      {mode === 'rw' && permission === 'full' ? (
        <div className="banner warn">
          <span>完全权限已开启：所有操作都会直接执行，不再弹出确认。灾难性命令仍会被拒绝。</span>
        </div>
      ) : null}

      {provider && provider.kind === 'deepseek' && !provider.apiKeySet ? (
        <div className="banner warn">
          <span>DeepSeek 还没有填写 API Key，填写后才能对话。</span>
          <button className="btn small" onClick={() => onNavigate('settings')}>
            去填写
          </button>
        </div>
      ) : null}

      {sshTarget ? (
        moved || missing ? <div className="banner warn">原机器已移除或地址已变更，对话仅供查看。</div>
          : unconfigured.length > 0 ? (
            <div className="banner warn">
              <span>当前机器未配置{mode === 'ro' ? '只读' : '读写'}账号。</span>
              <button className="btn small" onClick={() => onNavigate('machines')}>去配置</button>
            </div>
          ) : null
      ) : missing || (sessionId && !chosen.length) ? (
        <div className="banner warn">
          <span>{missing ? '所选机器已被删除，请重新核对本对话的机器。' : '请选择机器后继续对话。'}</span>
          <button className="btn small" disabled={busy || loading} onClick={() => setPicking('edit')}>选择机器</button>
        </div>
      ) : unconfigured.length > 0 ? (
        <div className="banner warn">
          <span>{unconfigured.map((m) => machineLabel(m.name, m.host)).join('、')} 未配置{mode === 'ro' ? '只读' : '读写'}账号，请配置或取消选择。</span>
          <button className="btn small" onClick={() => onNavigate('machines')}>
            去配置
          </button>
        </div>
      ) : null}

      <div
        className="messages"
        ref={listRef}
        onWheel={(event) => {
          const element = event.currentTarget;
          if (event.deltaY < 0 && element.scrollHeight > element.clientHeight) {
            autoScrollRef.current = false;
          }
        }}
        onScroll={(event) => {
          const element = event.currentTarget;
          autoScrollRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 8;
        }}
      >
        {loading && <div className="muted">正在加载对话…</div>}
        {!loading && (!sessionId || sshTarget) && items.length === 0 ? (
          <div className="chat-empty">
            <div className="chat-empty-mark">›_</div>
            <h2>告诉我要查什么</h2>
            <p className="muted">
              只读模式只能诊断；读写模式可修改，手动模式的写操作会先确认，完全权限直接执行。
            </p>
            {machines.length === 0 ? (
              <div className="empty-actions">
                <button className="btn primary" onClick={() => onNavigate('machines')}>
                  先添加一台机器
                </button>
              </div>
            ) : (
              <div className="examples">
                {EXAMPLES.map((example) => (
                  <button key={example} className="example" onClick={() => setInput(example)}>
                    {example}
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : null}

        <MessageClock>{conversationNodes}</MessageClock>

      </div>

      {showIssues && selected.length > 0 ? (
        <div className={`selection-bar ${shake ? 'shake' : ''}`}>
          <span>
            已选 <strong>{selected.length}</strong> 条对话
          </span>
          <button className="btn primary small" onClick={summarizeSelection} disabled={summarizing}>
            {summarizing ? '总结中…' : '总结问题'}
          </button>
          <button className="btn ghost small" onClick={() => setSelected([])} disabled={summarizing}>
            清空
          </button>
        </div>
      ) : null}

      <div className="composer">
        <div className="composer-box">
          <textarea
            value={voice.active ? appendDictation(input, voice.partial) : input}
            placeholder={busy ? '任务执行中…' : '描述你要查或要改的事情，Enter 发送，Shift+Enter 换行'}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                requestSend();
              }
            }}
            rows={3}
            disabled={busy || loading || voice.active || !!picking}
          />
          <VoiceFeedback voice={voice} />
          <div className="composer-toolbar">
            <div className="composer-toolbar-left">
              {mode === 'rw' ? (
                <select
                  className={`permission-select ${permission === 'full' ? 'full' : ''}`}
                  value={permission}
                  onChange={(event) => setPermission(event.target.value === 'full' ? 'full' : 'manual')}
                  disabled={busy}
                  title="写操作确认方式"
                >
                  <option value="manual">手动模式</option>
                  <option value="full">完全权限</option>
                </select>
              ) : (
                <div className="mode-hint">只读模式</div>
              )}
            </div>
            <div className="composer-toolbar-right">
              <div className="composer-model">
                <select
                  value={providerId}
                  onChange={(event) => setProviderId(event.target.value)}
                  disabled={busy}
                  title="选择模型"
                >
                  {providers.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.model}
                    </option>
                  ))}
                </select>
              </div>
              <VoiceButton
                voice={voice}
                disabled={busy || loading || confirmOpen || !!picking}
                onComplete={(text) => setInput((draft) => appendDictation(draft, text))}
              />
              <button
                className="send-arrow"
                onClick={requestSend}
                disabled={busy || loading || voice.active || !input.trim() || !ready || !provider}
                title="发送"
                aria-label="发送"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path
                    d="M12 19V5M6 11l6-6 6 6"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            </div>
          </div>
        </div>
      </div>

      {showIssues && alreadyIssues.length > 0 ? (
        <Modal
          title="所选对话已有汇总"
          onClose={() => setAlreadyIssues([])}
          footer={
            <button className="btn ghost" onClick={() => setAlreadyIssues([])}>
              关闭
            </button>
          }
        >
          <p>选中的对话里已经有汇总过的问题，本次不会重复生成。</p>
          <div className="already-list">
            {alreadyIssues.map((issue) => (
              <button
                key={issue.id}
                className="already-item"
                onClick={() => {
                  setAlreadyIssues([]);
                  onOpenIssue(issue.id);
                }}
              >
                <span className="already-date">{issue.date}</span>
                <span>{issue.summary}</span>
              </button>
            ))}
          </div>
        </Modal>
      ) : null}

      {confirmOpen && ready && provider ? (
        <Modal
          title="确认发送"
          onClose={() => setConfirmOpen(false)}
          footer={
            <>
              <button className="btn ghost" onClick={() => setConfirmOpen(false)}>
                取消
              </button>
              <button className="btn primary" onClick={doSend}>
                确认发送
              </button>
            </>
          }
        >
          <div className="confirm-grid">
            {chosen.map((m) => (
              <div className="span-2" key={m.id}>
                <span className="muted">{machineLabel(m.name, m.host)}</span>
                <strong className="target-detail">{accountName(m)} · 端口 {m.port}</strong>
              </div>
            ))}
            <div>
              <span className="muted">模式</span>
              <strong className={mode === 'rw' ? 'warn-text' : ''}>
                {mode === 'ro' ? '只读' : '读写 · 手动模式'}
              </strong>
            </div>
            <div>
              <span className="muted">模型</span>
              <strong>
                {provider.model}
              </strong>
            </div>
          </div>
          {mode === 'rw' ? (
            <p className="warn-box">手动模式下写操作会单独弹确认，可以通过“拒绝”中止。</p>
          ) : (
            <p className="hint-box">只读模式使用只读账号登录，物理上无法修改服务器。</p>
          )}
        </Modal>
      ) : null}
      </>}
    </div>
  );
  return dock ? createPortal(content, dock) : content;
}
