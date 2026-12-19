import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, ApiError, streamChatRequest } from '../api';
import { Modal } from '../components/Modal';
import { MarkdownContent } from '../components/MarkdownContent';
import { appendDictation, useVoiceInput } from '../voice/useVoiceInput';
import { VoiceButton, VoiceFeedback } from '../voice/VoiceControl';
import { orderedSelectedIds, toggleTurnSelection } from '../selection';
import type { IssueSummary, Machine, Mode, PermissionMode, Provider, Turn } from '../types';

type ToolStatus = 'waiting' | 'running' | 'ok' | 'error' | 'denied' | 'stopped';

type ItemMeta = {
  runId?: string;
  sessionId?: string;
  historical?: boolean;
  interrupted?: boolean;
  permission?: PermissionMode;
};

type Item =
  | ({ kind: 'user'; id: string; content: string; mode: Mode } & ItemMeta)
  | ({ kind: 'assistant'; id: string; content: string; streaming: boolean; final?: boolean } & ItemMeta)
  | ({
      kind: 'tool';
      id: string;
      tool: string;
      command: string;
      risk: string;
      action: string;
      status: ToolStatus;
      output?: string;
      exitCode?: number | null;
      durationMs?: number;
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

function ToolCard({
  item,
  onDecide,
}: {
  item: ToolItem;
  onDecide: (approvalId: string, approved: boolean) => void;
}) {
  const [open, setOpen] = useState(item.approval?.status === 'pending');

  useEffect(() => {
    if (item.approval?.status === 'pending') setOpen(true);
  }, [item.approval?.status]);

  const approval = item.approval;
  const output = item.output;

  return (
    <div className={`tool-card ${item.status}`}>
      <button type="button" className="tool-head" onClick={() => setOpen((value) => !value)} aria-expanded={open}>
        <span className="tool-chevron">{open ? '▾' : '▸'}</span>
        <span className="tool-name">{item.tool}</span>
        <code className="tool-cmd">{item.command}</code>
        <span className={`badge risk-${item.risk}`}>{item.risk}</span>
        <span className={`badge status-${item.status}`}>{statusLabel(item.status)}</span>
      </button>

      {open ? (
        <div className="tool-body">
          <pre className="tool-command">{item.command}</pre>

          {approval ? (
            <div className="tool-approval">
              <span
                className={`badge ${
                  approval.status === 'approved'
                    ? 'ok-soft'
                    : approval.status === 'denied'
                      ? 'risk-L3'
                      : 'risk-L2'
                }`}
              >
                {approval.status === 'approved'
                  ? '已审批'
                  : approval.status === 'denied'
                    ? '已拒绝'
                    : '写操作需要确认'}
              </span>
              {approval.status === 'pending' ? (
                <div className="approval-actions">
                  <button className="btn primary small" onClick={() => onDecide(approval.id, true)}>
                    允许
                  </button>
                  <button className="btn ghost small" onClick={() => onDecide(approval.id, false)}>
                    拒绝
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          {output ? (
            <div className="tool-output-block">
              <div className="tool-output-meta">
                输出
                {item.exitCode !== undefined && item.exitCode !== null ? ` · exit ${item.exitCode}` : ''}
                {item.durationMs !== undefined ? ` · ${item.durationMs}ms` : ''}
              </div>
              <pre className="tool-output">{output}</pre>
            </div>
          ) : null}

          {!output && !approval && (item.status === 'running' || item.status === 'waiting') ? (
            <div className="tool-running">{item.status === 'waiting' ? '等待确认…' : '执行中…'}</div>
          ) : null}
        </div>
      ) : null}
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
          <span className={`badge ${item.mode === 'rw' ? 'risk-L2' : 'risk-L0'}`}>
            {modeLabel}
          </span>
          {item.historical ? <span className="badge soft">历史</span> : null}
        </div>
        <div className="msg-body">{item.content}</div>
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
    return <ToolCard item={item} onDecide={onDecide} />;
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
  const failed = tools.some((tool) => tool.status === 'error');

  return (
    <div className="thinking">
      <button type="button" className="thinking-head" onClick={() => setOpen((value) => !value)} aria-expanded={open}>
        <span className="tool-chevron">{open ? '▾' : '▸'}</span>
        <span className="thinking-title">思考过程</span>
        {tools.length > 0 ? <span className="thinking-meta">{tools.length} 条命令</span> : null}
        <span className="thinking-status">
          {pending ? (
            <span className="badge risk-L2">等待确认</span>
          ) : running ? (
            <span className="thinking-running">
              <span className="streaming-dot" />
              执行中
            </span>
          ) : (
            <span className={`badge ${failed ? 'status-error' : 'status-ok'}`}>{failed ? '有失败' : '完成'}</span>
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
          active={finals.length === 0 && errors.length === 0}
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
        tool: event.tool,
        command: event.command,
        risk: event.risk,
        action: 'allow',
        status: denied ? 'denied' : event.exitCode === 0 ? 'ok' : 'error',
        output: event.output,
        exitCode: event.exitCode ?? undefined,
        durationMs: event.durationMs,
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

  return items;
}

export default function ChatPage({
  active,
  onNavigate,
  onOpenIssue,
}: {
  active: boolean;
  onNavigate: (view: 'machines' | 'credentials' | 'settings' | 'issues' | 'records') => void;
  onOpenIssue: (issueId: string) => void;
}) {
  const [machines, setMachines] = useState<Machine[]>([]);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [machineId, setMachineId] = useState('');
  const [providerId, setProviderId] = useState('');
  const [mode, setMode] = useState<Mode>('ro');
  const [permission, setPermission] = useState<PermissionMode>('manual');
  const [items, setItems] = useState<Item[]>([]);
  const [input, setInput] = useState('');
  const voice = useVoiceInput();
  const [busy, setBusy] = useState(false);
  const [sessionId, setSessionId] = useState<string | undefined>();
  const [runId, setRunId] = useState<string | undefined>();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [error, setError] = useState('');
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [contextTurns, setContextTurns] = useState<Turn[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [summarizing, setSummarizing] = useState(false);
  const [shake, setShake] = useState(false);
  const [alreadyIssues, setAlreadyIssues] = useState<IssueSummary[]>([]);
  const [summaryNotice, setSummaryNotice] = useState<IssueSummary | null>(null);

  useEffect(() => {
    if (!active) voice.cancel();
  }, [active]);

  const assistantIdRef = useRef<string | null>(null);
  const runIdRef = useRef<string | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const autoScrollRef = useRef(true);
  const streamSeqRef = useRef(0);
  const activeStreamRef = useRef<number | null>(null);

  const machine = machines.find((item) => item.id === machineId);
  const provider = providers.find((item) => item.id === providerId);
  const accountName = mode === 'ro' ? machine?.roAccount : machine?.rwAccount;
  const hasStreamingOutput = items.some((item) => item.kind === 'assistant' && item.streaming);
  const changeBaseMode = (next: Mode) => {
    setMode(next);
    if (next === 'ro') setPermission('manual');
  };

  const selectableTurns = useMemo(() => {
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
  }, [items]);

  const selectableIds = useMemo(() => new Set(selectableTurns.map((turn) => turn.id)), [selectableTurns]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);

  const refreshOptions = async () => {
    try {
      const [machineList, providerList] = await Promise.all([
        api<Machine[]>('/api/machines'),
        api<Provider[]>('/api/providers'),
      ]);
      setMachines(machineList);
      setProviders(providerList);
      setMachineId((current) =>
        machineList.some((item) => item.id === current) ? current : machineList[0]?.id || '',
      );
      setProviderId((current) =>
        providerList.some((item) => item.id === current)
          ? current
          : providerList.find((item) => item.isDefault)?.id || providerList[0]?.id || '',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void refreshOptions();
  }, []);

  useEffect(() => {
    if (active) void refreshOptions();
  }, [active]);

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
  }, [items, busy]);

  const resetConversation = () => {
    voice.cancel();
    const activeRun = runIdRef.current;
    activeStreamRef.current = null;
    abortRef.current?.abort();
    abortRef.current = null;
    assistantIdRef.current = null;
    runIdRef.current = null;
    sessionIdRef.current = null;
    setBusy(false);
    if (activeRun) {
      void api(`/api/runs/${activeRun}/cancel`, { method: 'POST' }).catch(() => undefined);
    }
    autoScrollRef.current = true;
    setItems([]);
    setSessionId(undefined);
    setRunId(undefined);
    setError('');
    setSelected([]);
    setHistoryCursor(null);
    setHistoryLoaded(false);
    setContextTurns([]);
    setSummaryNotice(null);
    setAlreadyIssues([]);
  };

  const onMachineChange = (id: string) => {
    setMachineId(id);
    resetConversation();
  };

  const handleEvent = (event: string, data: any) => {
    switch (event) {
      case 'meta':
        runIdRef.current = data.runId;
        sessionIdRef.current = data.sessionId;
        setSessionId(data.sessionId);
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
            index === target ? { ...item, runId: data.runId, sessionId: data.sessionId } : item,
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
            if (!attached && item.kind === 'tool' && item.action === 'approve' && !item.approval) {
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
                  status: data.ok ? 'ok' : 'error',
                  output: data.output,
                  exitCode: data.exitCode,
                  durationMs: data.durationMs,
                }
              : item,
          ),
        );
        break;
      case 'final':
        assistantIdRef.current = null;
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
      case 'done':
        setBusy(false);
        setRunId(undefined);
        break;
      default:
        break;
    }
  };

  const requestSend = () => {
    if (voice.active || busy) return;
    if (!machine) {
      setError('请先选择一台机器');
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
    if (!machine || !provider || voice.active || busy) return;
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
    setItems((prev) => [...prev, { kind: 'user', id: uid(), content: text, mode, permission }]);

    const controller = new AbortController();
    abortRef.current = controller;
    const streamId = ++streamSeqRef.current;
    activeStreamRef.current = streamId;
    try {
      await streamChatRequest(
        {
          machineId: machine.id,
          providerId: provider.id,
          mode,
          permission,
          message: text,
          sessionId,
          contextTurnIds: contextTurns.map((turn) => turn.id),
        },
        (event, data) => {
          if (activeStreamRef.current !== streamId) return;
          handleEvent(event, data);
        },
        controller.signal,
      );
    } catch (err) {
      if (activeStreamRef.current === streamId && (err as Error).name !== 'AbortError') {
        setItems((prev) => [...prev, { kind: 'error', id: uid(), content: (err as Error).message }]);
      }
    } finally {
      if (activeStreamRef.current === streamId) {
        activeStreamRef.current = null;
        abortRef.current = null;
        assistantIdRef.current = null;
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

    setItems((prev) => {
      let hadStreaming = false;
      const next: Item[] = prev.map((item) => {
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
              output: item.output ?? '已停止当前任务。',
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

  const decideApproval = async (approvalId: string, approved: boolean) => {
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
  };

  const toggleTurn = (runId: string) => {
    const target = selectableTurns.find((turn) => turn.id === runId);
    if (!target) return;
    const result = toggleTurnSelection(selected, selectableTurns, target);
    if (result.error) setError(result.error);
    else setError('');
    setSelected(result.selected);
  };

  const loadHistory = async () => {
    if (!machine || historyLoading) return;
    if (historyLoaded && !historyCursor) return;
    setHistoryLoading(true);
    setError('');
    try {
      const params = new URLSearchParams({ machineId: machine.id, limit: '5' });
      if (sessionId) params.set('excludeSessionId', sessionId);
      if (historyLoaded && historyCursor) params.set('before', historyCursor);
      const data = await api<{ turns: Turn[]; nextCursor: string | null }>(`/api/history?${params.toString()}`);
      setHistoryLoaded(true);
      setHistoryCursor(data.nextCursor);
      if (data.turns.length === 0) {
        setError('没有更早的历史对话');
        return;
      }
      const existing = new Set(items.map((item) => item.runId).filter(Boolean));
      const freshTurns = data.turns.filter((turn) => !existing.has(turn.id));
      if (freshTurns.length === 0) {
        setError(data.nextCursor ? '当前页都是已显示的对话，再点一次加载更早的内容' : '没有更早的历史对话');
        return;
      }
      setItems((prev) => [...freshTurns.flatMap(turnToItems), ...prev]);
      setContextTurns((prev) => {
        const map = new Map(prev.map((turn) => [turn.id, turn]));
        for (const turn of freshTurns) map.set(turn.id, turn);
        return [...map.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      });
      autoScrollRef.current = false;
      requestAnimationFrame(() => {
        if (listRef.current) listRef.current.scrollTop = 0;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setHistoryLoading(false);
    }
  };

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

  return (
    <div className="page chat-page">
      <header className="chat-head">
        <div className="chat-head-left">
          <div className="field inline">
            <span className="field-label">机器</span>
            <select value={machineId} onChange={(event) => onMachineChange(event.target.value)}>
              <option value="">选择机器…</option>
              {machines.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} · {item.host}
                </option>
              ))}
            </select>
          </div>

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
          {machine ? (
            <span className={`account-chip ${mode === 'rw' ? 'warning' : ''}`}>
              {mode === 'ro' ? '只读' : '读写'} · {accountName || '未配置账号'}
            </span>
          ) : null}
          {busy || hasStreamingOutput ? (
            <button className="btn danger small" onClick={stop}>
              停止
            </button>
          ) : (
            <button className="btn ghost small" onClick={resetConversation} disabled={items.length === 0}>
              新对话
            </button>
          )}
        </div>
      </header>

      {error ? (
        <div className="banner error">
          <span>{error}</span>
          <button className="icon-btn" onClick={() => setError('')}>
            ×
          </button>
        </div>
      ) : null}

      {summaryNotice ? (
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

      {machine && mode === 'ro' && !machine.roAccount ? (
        <div className="banner warn">
          <span>这台机器还没有配置只读账号，只读模式无法登录。</span>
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
        <div className="history-bar">
          <button
            className="btn ghost small"
            onClick={loadHistory}
            disabled={!machine || historyLoading || (historyLoaded && !historyCursor)}
          >
            {historyLoading
              ? '加载中…'
              : !historyLoaded
                ? '历史对话'
                : historyCursor
                  ? '加载更早 5 条'
                  : '没有更早的对话'}
          </button>
          <span className="muted">每次加载 5 条，加载出的历史对话会自动关联为上下文</span>
        </div>

        {contextTurns.length > 0 ? (
          <div className="history-context-bar">
            <span>已关联历史对话 {contextTurns.length} 条，后续消息会自动带上这些上下文。</span>
            <button className="btn ghost small" onClick={() => setContextTurns([])} disabled={busy}>
              取消关联
            </button>
          </div>
        ) : null}

        {items.length === 0 ? (
          <div className="chat-empty">
            <div className="chat-empty-mark">›_</div>
            <h2>选择机器，然后告诉我要查什么</h2>
            <p className="muted">
              只读模式只能诊断；读写模式可修改，手动模式的写操作会先确认，完全权限直接执行。
            </p>
            {!machine ? (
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

        {renderConversation(items, decideApproval, {
          selected: selectedSet,
          selectable: selectableIds,
          onToggle: toggleTurn,
        })}
      </div>

      {selected.length > 0 ? (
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
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                requestSend();
              }
            }}
            rows={3}
            disabled={busy || voice.active}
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
                      {item.name} · {item.model}
                    </option>
                  ))}
                </select>
              </div>
              <VoiceButton
                voice={voice}
                disabled={busy || confirmOpen}
                onComplete={(text) => setInput((draft) => appendDictation(draft, text))}
              />
              <button
                className="send-arrow"
                onClick={requestSend}
                disabled={busy || voice.active || !input.trim() || !machine}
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

      {alreadyIssues.length > 0 ? (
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

      {confirmOpen && machine && provider ? (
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
            <div>
              <span className="muted">机器</span>
              <strong>{machine.name}</strong>
            </div>
            <div>
              <span className="muted">地址</span>
              <strong>
                {machine.host}:{machine.port}
              </strong>
            </div>
            <div>
              <span className="muted">模式</span>
              <strong className={mode === 'rw' ? 'warn-text' : ''}>
                {mode === 'ro' ? '只读' : '读写 · 手动模式'}
              </strong>
            </div>
            <div>
              <span className="muted">账号</span>
              <strong>{accountName || '未配置'}</strong>
            </div>
            <div>
              <span className="muted">模型</span>
              <strong>
                {provider.name} · {provider.model}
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
    </div>
  );
}
