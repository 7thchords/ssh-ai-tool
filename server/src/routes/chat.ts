import crypto from 'node:crypto';
import { setImmediate as waitForImmediate } from 'node:timers/promises';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { AppContext, TerminalBinding } from '../context.js';
import { now, resolveAccount, secretKeyForProvider } from '../context.js';
import { compactHistory, conversationHistory, lookupHistory, prepareHistory } from '../agent/memory.js';
import { runAgent } from '../agent/loop.js';
import type { AgentTarget, ApprovalRequest } from '../agent/types.js';
import type { ChatMessage, Machine, Mode, PermissionMode, RunRecord, Session, Turn } from '../types.js';

const pendingApprovals = new Map<string, (approved: boolean) => void>();
const activeRuns = new Map<string, AbortController>();

const APPROVAL_TIMEOUT_MS = 5 * 60_000;

function sseSend(reply: FastifyReply, event: string, payload: unknown): void {
  if (reply.raw.writableEnded || reply.raw.destroyed) return;
  try {
    reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  } catch {
    /* client went away */
  }
}

function selectedMachines(ctx: AppContext, ids: unknown): Machine[] {
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length) throw new Error('机器列表无效或重复');
  return ids.map((id) => {
    const machine = ctx.store.data.machines.find((item) => item.id === id);
    if (!machine) throw new Error('机器不存在，请重新选择');
    return machine;
  });
}

function sessionMachines(machines: Machine[]) {
  return {
    machineIds: machines.map((machine) => machine.id),
    machineId: machines.length === 1 ? machines[0].id : undefined,
    machineName: machines.map((machine) => machine.name).join('、'),
  };
}

// Freeze the authorized endpoint and identity across model calls and approval waits.
// Keep credentials and secrets out of the prompt, event stream and persisted snapshots.
function bindTarget(ctx: AppContext, original: Machine, mode: Mode): AgentTarget {
  const machine = structuredClone(original);
  const { id: machineId, name, host, port } = machine;
  const { credential, secret } = resolveAccount(ctx, machine, mode);
  const { id, username: account, updatedAt } = credential;
  return {
    machine,
    info: { machineId, name, host, port, account },
    resolve() {
      const current = ctx.store.data.machines.find((item) => item.id === machineId);
      if (!current || current.host !== host || current.port !== port || current.name !== name ||
          (machine.hostFingerprint && current.hostFingerprint !== machine.hostFingerprint)) {
        throw new Error('目标机器已变更或移除，请重新核对');
      }
      machine.hostFingerprint = current.hostFingerprint;
      const live = resolveAccount(ctx, current, mode);
      if (live.credential.id !== id || live.credential.username !== account ||
          live.credential.updatedAt !== updatedAt || live.secret !== secret) {
        throw new Error('目标机器的登录凭据已变更，请重新核对');
      }
      return live;
    },
  };
}

// Registered with the terminal service. Only a live, authenticated terminal
// can create a bound conversation, and its target never comes from the UI.
export function registerTerminalChats(app: FastifyInstance, ctx: AppContext, connections: Map<string, TerminalBinding>) {
  ctx.terminalBindings = connections;
  app.post<{ Params: { id: string } }>('/api/terminal/:id/chat', async (request, reply) => {
    const terminal = connections.get(request.params.id);
    if (!terminal) return reply.code(409).send({ error: 'SSH 连接已关闭，请重新连接' });
    const { machineId, host, port } = terminal;
    const db = ctx.store.data;
    const machine = db.machines.find((m) => m.id === machineId);
    if (!machine || machine.host !== host || machine.port !== port) {
      return reply.code(409).send({ error: '机器地址已变更或机器已删除，请重新连接' });
    }
    const existing = db.sessions.find((s) => s.id === terminal.chatId);
    if (existing) return { session: existing, turns: db.turns.filter((turn) => turn.sessionId === existing.id) };
    // No database write on open. Disconnecting drops the binding and its unsent draft.
    if (terminal.draft) return { session: terminal.draft, turns: [] };
    const provider = db.providers.find((item) => item.isDefault) ?? db.providers[0];
    const createdAt = now();
    const session: Session = {
      id: crypto.randomUUID(),
      ...sessionMachines([machine]),
      sshTarget: { machineId, host, port },
      providerId: provider?.id ?? '',
      title: 'SSH · ' + machine.name,
      createdAt,
      updatedAt: createdAt,
    };
    terminal.draft = session;
    return { session, turns: [] };
  });
}

export async function registerChatRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const running = (sessionId: string) =>
    ctx.store.data.runs.some((run) => run.sessionId === sessionId && activeRuns.has(run.id));

  const historyFor = (sessionId: string) => conversationHistory(
    ctx.store.data.messages.filter((item) => item.sessionId === sessionId),
    ctx.store.data.turns.filter((item) => item.sessionId === sessionId),
  );

  const historyJobs = new Map<string, { controller: AbortController; task: Promise<void> }>();
  let closing = false;

  const cancelHistory = (sessionId: string) => {
    const job = historyJobs.get(sessionId);
    if (!job) return;
    historyJobs.delete(sessionId);
    job.controller.abort();
  };

  const scheduleHistory = (session: Session) => {
    if (closing || running(session.id) || historyJobs.has(session.id)) return;
    const controller = new AbortController();
    const task = waitForImmediate().then(async () => {
      if (controller.signal.aborted || running(session.id)) return;
      const provider = ctx.store.data.providers.find((item) => item.id === session.providerId);
      if (!provider) return;
      const apiKey = ctx.secrets.get(secretKeyForProvider(provider.id)) ?? '';
      if (!apiKey && provider.kind === 'deepseek') return;
      await compactHistory(session, historyFor(session.id), structuredClone(provider), apiKey, controller.signal, () => ctx.store.save());
    }).catch(() => {
      if (!controller.signal.aborted) app.log.warn({ sessionId: session.id }, 'Background conversation summary failed; will retry on a later turn');
    }).finally(() => {
      if (historyJobs.get(session.id)?.controller === controller) historyJobs.delete(session.id);
    });
    historyJobs.set(session.id, { controller, task });
  };

  app.addHook('onClose', async () => {
    closing = true;
    const jobs = [...historyJobs.values()];
    historyJobs.clear();
    for (const job of jobs) job.controller.abort();
    await Promise.all(jobs.map((job) => job.task));
  });

  app.get('/api/sessions', async () =>
    ctx.store.data.sessions.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
  );

  app.get('/api/sessions/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const session = ctx.store.data.sessions.find((item) => item.id === id);
    if (!session) return reply.code(404).send({ error: '对话不存在' });
    const turns = ctx.store.data.turns
      .filter((turn) => turn.sessionId === id)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    // Opening a saved conversation also resumes unfinished background compaction.
    scheduleHistory(session);
    return { session, turns };
  });

  app.put('/api/sessions/:id/machines', async (request, reply) => {
    const { id } = request.params as { id: string };
    const session = ctx.store.data.sessions.find((s) => s.id === id);
    if (!session) return reply.code(404).send({ error: '对话不存在' });
    if (session.sshTarget) return reply.code(409).send({ error: 'SSH 对话已绑定原机器，无法更换或增减机器' });
    if (running(id)) return reply.code(409).send({ error: '任务运行期间不能更换机器' });
    const { machineIds } = (request.body ?? {}) as { machineIds?: unknown };
    try {
      const scope = sessionMachines(selectedMachines(ctx, machineIds));
      Object.assign(session, scope, { requiresExplicitTarget: true, updatedAt: now() });
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
    ctx.store.save();
    return session;
  });

  app.patch('/api/sessions/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const session = ctx.store.data.sessions.find((item) => item.id === id);
    if (!session) return reply.code(404).send({ error: '对话不存在' });
    const { title } = (request.body ?? {}) as { title?: unknown };
    if (typeof title !== 'string' || !title.trim() || title.trim().length > 100) {
      return reply.code(400).send({ error: '请输入 1 到 100 个字符的标题' });
    }
    session.title = title.trim();
    ctx.store.save();
    return session;
  });

  app.delete('/api/sessions/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const db = ctx.store.data;
    if (!db.sessions.some((session) => session.id === id)) return reply.code(404).send({ error: '对话不存在' });
    if (running(id)) return reply.code(409).send({ error: '请先停止当前任务' });
    cancelHistory(id);
    // Command audit records have an independent lifetime.
    db.sessions = db.sessions.filter((s) => s.id !== id);
    db.messages = db.messages.filter((m) => m.sessionId !== id);
    db.turns = db.turns.filter((turn) => turn.sessionId !== id);
    db.issues = db.issues.filter((issue) => issue.sessionId !== id);
    ctx.store.save();
    return { ok: true };
  });

  app.get('/api/sessions/:id/messages', async (request, reply) => {
    const { id } = request.params as { id: string };
    const session = ctx.store.data.sessions.find((item) => item.id === id);
    if (!session) return reply.code(404).send({ error: '会话不存在' });
    return ctx.store.data.messages
      .filter((message) => message.sessionId === id)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  });

  app.post('/api/approvals/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const resolve = pendingApprovals.get(id);
    if (!resolve) return reply.code(404).send({ error: '审批已失效或已完成' });
    const body = (request.body ?? {}) as { approved?: boolean };
    resolve(body.approved === true);
    return { ok: true };
  });

  app.post('/api/runs/:id/cancel', async (request, reply) => {
    const { id } = request.params as { id: string };
    const controller = activeRuns.get(id);
    if (!controller) return reply.code(404).send({ error: '任务不在运行中' });
    controller.abort();
    return { ok: true };
  });

  app.get('/api/runs/:id/toolcalls', async (request) => {
    const { id } = request.params as { id: string };
    return ctx.store.data.toolCalls.filter((call) => call.runId === id);
  });

  app.post('/api/chat', async (request, reply) => {
    const body = (request.body ?? {}) as any;
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    const mode: Mode = body.mode === 'rw' ? 'rw' : 'ro';
    const permission: PermissionMode = mode === 'rw' && body.permission === 'full' ? 'full' : 'manual';
    if (!message) return reply.code(400).send({ error: '消息不能为空' });

    if (body.machineIds !== undefined && body.machineId !== undefined) {
      return reply.code(400).send({ error: '请只提交一份机器清单' });
    }
    const ids = body.machineIds === undefined ? [body.machineId] : body.machineIds;
    if (!Array.isArray(ids) || !ids.length) return reply.code(400).send({ error: '请至少选择一台机器' });
    let session: Session | undefined;
    let draftOwner: TerminalBinding | undefined;
    if (body.sessionId !== undefined) {
      session = ctx.store.data.sessions.find((item) => item.id === body.sessionId);
      if (!session && typeof body.sessionId === 'string') {
        draftOwner = Array.from(ctx.terminalBindings?.values() ?? []).find(t => t.draft?.id === body.sessionId);
        session = draftOwner?.draft;
      }
      if (!session) return reply.code(404).send({ error: '对话不存在，请新建对话' });
      if (session.sshTarget) {
        const target = session.sshTarget;
        const machine = ctx.store.data.machines.find((m) => m.id === target.machineId);
        if (ids.length !== 1 || ids[0] !== target.machineId || !machine ||
            machine.host !== target.host || machine.port !== target.port) {
          return reply.code(409).send({ error: 'SSH 对话仅限原机器和地址，请核对机器或重新建立 SSH 连接' });
        }
      }
      const allowed = session.machineIds ?? [session.machineId];
      if (ids.length !== allowed.length || !allowed.every((id) => ids.includes(id))) {
        return reply.code(409).send({ error: '对话的机器范围已变化，请重新打开对话核对' });
      }
      if (running(session.id)) return reply.code(409).send({ error: '当前对话有任务正在运行' });
    }
    const provider =
      (typeof body.providerId === 'string' && ctx.store.data.providers.find((item) => item.id === body.providerId)) ||
      ctx.store.data.providers.find((item) => item.isDefault) ||
      ctx.store.data.providers[0];
    if (!provider) return reply.code(400).send({ error: '请先在设置里添加模型接口' });

    const apiKey = ctx.secrets.get(secretKeyForProvider(provider.id)) ?? '';
    if (!apiKey && provider.kind === 'deepseek') {
      return reply.code(400).send({ error: '还没有填写 DeepSeek API Key，请到设置页填写后重试' });
    }

    let machines: Machine[];
    let targets: AgentTarget[];
    try {
      machines = selectedMachines(ctx, ids);
      targets = machines.map((machine) => bindTarget(ctx, machine, mode));
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }

    const snapshots = targets.map((target) => target.info);
    const single = snapshots.length === 1 ? snapshots[0] : undefined;
    // Create the conversation and its first turn together, only after validation.
    if (!session || draftOwner) {
      session = {
        id: session?.id ?? crypto.randomUUID(),
        sshTarget: session?.sshTarget,
        ...sessionMachines(machines),
        requiresExplicitTarget: machines.length > 1,
        providerId: provider.id,
        title: message.replace(/\s+/g, ' ').slice(0, 60),
        createdAt: now(),
        updatedAt: now(),
      };
      ctx.store.data.sessions.push(session);
    }
    if (session.sshTarget && session.title === 'SSH · ' + session.machineName &&
        !ctx.store.data.turns.some((turn) => turn.sessionId === session.id)) {
      session.title = message.replace(/\s+/g, ' ').slice(0, 60);
    }
    session.providerId = provider.id;
    session.updatedAt = now();

    // Give a new foreground turn priority over any in-progress background summary.
    cancelHistory(session.id);
    // Only the selected conversation contributes context, even on the same machine.
    const historyEntries = historyFor(session.id);

    const userMessage: ChatMessage = {
      id: crypto.randomUUID(),
      sessionId: session.id,
      role: 'user',
      targets: snapshots,
      content: message,
      mode,
      permission,
      createdAt: now(),
    };
    ctx.store.data.messages.push(userMessage);

    const run: RunRecord = {
      id: crypto.randomUUID(),
      sessionId: session.id,
      machineId: single?.machineId,
      targets: snapshots,
      mode,
      permission,
      account: single?.account,
      status: 'running',
      startedAt: now(),
    };
    ctx.store.data.runs.push(run);

    const turn: Turn = {
      id: run.id,
      sessionId: session.id,
      machineId: single?.machineId,
      targets: snapshots,
      mode,
      permission,
      account: single?.account,
      startedAt: run.startedAt,
      status: 'running',
      userText: message,
      events: [{ type: 'user', content: message, at: run.startedAt }],
    };
    ctx.store.data.turns.push(turn);
    ctx.store.save();
    if (draftOwner) {
      draftOwner.chatId = session.id;
      delete draftOwner.draft;
    }

    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const controller = new AbortController();
    activeRuns.set(run.id, controller);

    const heartbeat = setInterval(() => {
      if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.write(': ping\n\n');
    }, 15_000);
    heartbeat.unref?.();

    reply.raw.on('close', () => {
      if (!reply.raw.writableEnded) controller.abort();
    });

    sseSend(reply, 'meta', {
      type: 'meta',
      runId: run.id,
      startedAt: run.startedAt,
      sessionId: session.id,
      mode,
      permission,
      account: single?.account,
      machineId: single?.machineId,
      targets: snapshots,
      machineName: single?.name,
      provider: provider.name,
    });

    let finalText = '';
    try {
      const context = prepareHistory(session, historyEntries, provider.supportsTools);
      for await (const event of runAgent({
        runId: run.id,
        targets,
        requireMachineId: !!session.requiresExplicitTarget,
        mode,
        permission,
        provider,
        apiKey,
        history: context.messages,
        lookupHistory: (args) => lookupHistory(historyEntries, args),
        userText: message,
        ssh: ctx.ssh,
        signal: controller.signal,
        requestApproval: (approval: ApprovalRequest) =>
          new Promise<boolean>((resolve) => {
            if (controller.signal.aborted) return resolve(false);
            const finish = (approved: boolean) => {
              clearTimeout(timer);
              pendingApprovals.delete(approval.id);
              controller.signal.removeEventListener('abort', cancel);
              resolve(approved);
            };
            const cancel = () => finish(false);
            const timer = setTimeout(cancel, APPROVAL_TIMEOUT_MS);
            pendingApprovals.set(approval.id, finish);
            controller.signal.addEventListener('abort', cancel, { once: true });
          }),
        onAudit: (record) => {
          const toolEvent = {
            type: 'tool' as const,
            id: crypto.randomUUID(),
            target: record.target,
            tool: record.tool,
            command: record.command,
            risk: record.risk,
            approved: record.approved,
            exitCode: record.exitCode ?? null,
            durationMs: record.durationMs,
            output: record.output ?? record.outputPreview,
            at: now(),
          };
          const currentTurn = ctx.store.data.turns.find((item) => item.id === record.runId);
          if (currentTurn) currentTurn.events.push(toolEvent);

          ctx.store.data.toolCalls.push({
            id: crypto.randomUUID(),
            createdAt: now(),
            runId: record.runId,
            target: record.target,
            tool: record.tool,
            command: record.command,
            risk: record.risk,
            approved: record.approved,
            exitCode: record.exitCode ?? undefined,
            durationMs: record.durationMs,
            outputPreview: record.outputPreview,
          });
          ctx.store.save();
        },
      })) {
        if (event.type === 'final') {
          finalText = event.content;
          if (event.missing?.length) turn.missing = event.missing;
        }
        sseSend(reply, event.type, event);
      }
      run.status = 'done';
      turn.status = 'done';
      turn.endedAt = now();
      if (finalText) {
        turn.events.push({ type: 'assistant', content: finalText, at: turn.endedAt });
      }
    } catch (error) {
      const aborted = controller.signal.aborted;
      run.status = aborted ? 'cancelled' : 'error';
      turn.status = aborted ? 'cancelled' : 'error';
      turn.endedAt = now();
      if (turn.status === 'error') {
        turn.error = error instanceof Error ? error.message : String(error);
        sseSend(reply, 'error', { type: 'error', message: turn.error });
      }
    } finally {
      clearInterval(heartbeat);
      run.endedAt = turn.endedAt ?? now();
      if (finalText) {
        const assistantMessage: ChatMessage = {
          id: crypto.randomUUID(),
          sessionId: session.id,
          role: 'assistant',
          targets: snapshots.filter((info) => turn.events.some(
            (event) => event.type === 'tool' && event.target?.machineId === info.machineId && event.approved !== false,
          )),
          content: finalText,
          mode,
          permission,
          createdAt: now(),
        };
        ctx.store.data.messages.push(assistantMessage);
      }
      session.updatedAt = now();
      ctx.store.save();

      activeRuns.delete(run.id);
      sseSend(reply, 'done', { type: 'done', runId: run.id, status: run.status, endedAt: run.endedAt });
      if (!reply.raw.writableEnded) reply.raw.end();
      if (run.status === 'done') scheduleHistory(session);
    }
  });
}
