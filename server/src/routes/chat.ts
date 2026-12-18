import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { AppContext } from '../context.js';
import { now, resolveAccount, secretKeyForProvider } from '../context.js';
import { runAgent, RUN_TIMEOUT_MESSAGE, RUN_TIMEOUT_MS } from '../agent/loop.js';
import type { ApprovalRequest } from '../agent/types.js';
import { archiveTurn } from '../archive.js';
import type { ChatMessage, Mode, PermissionMode, RunRecord, Session, Turn } from '../types.js';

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

export async function registerChatRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.get('/api/sessions', async (request) => {
    const { machineId } = request.query as { machineId?: string };
    const sessions = ctx.store.data.sessions
      .filter((session) => !machineId || session.machineId === machineId)
      .slice()
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return sessions;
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
    resolve(Boolean(body.approved));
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
    const mode: Mode = body.mode === 'ro' ? 'ro' : 'rw';
    const permission: PermissionMode = mode === 'rw' && body.permission === 'full' ? 'full' : 'manual';
    if (!message) return reply.code(400).send({ error: '消息不能为空' });

    const machine = ctx.store.data.machines.find((item) => item.id === body.machineId);
    if (!machine) return reply.code(400).send({ error: '请选择一台机器' });

    const provider =
      (typeof body.providerId === 'string' && ctx.store.data.providers.find((item) => item.id === body.providerId)) ||
      ctx.store.data.providers.find((item) => item.isDefault) ||
      ctx.store.data.providers[0];
    if (!provider) return reply.code(400).send({ error: '请先在设置里添加模型接口' });

    const apiKey = ctx.secrets.get(secretKeyForProvider(provider.id)) ?? '';
    if (!apiKey && provider.kind === 'deepseek') {
      return reply.code(400).send({ error: '还没有填写 DeepSeek API Key，请到设置页填写后重试' });
    }

    let account;
    try {
      account = resolveAccount(ctx, machine, mode);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }

    let session: Session | undefined;
    if (typeof body.sessionId === 'string') {
      session = ctx.store.data.sessions.find((item) => item.id === body.sessionId);
    }
    if (!session) {
      session = {
        id: crypto.randomUUID(),
        machineId: machine.id,
        providerId: provider.id,
        title: message.slice(0, 60),
        createdAt: now(),
        updatedAt: now(),
      };
      ctx.store.data.sessions.push(session);
    }
    session.machineId = machine.id;
    session.providerId = provider.id;
    session.updatedAt = now();

    const requestedContextIds: string[] = Array.isArray(body.contextTurnIds)
      ? Array.from(new Set(body.contextTurnIds.filter((id: unknown): id is string => typeof id === 'string')))
      : [];
    const contextTurns = requestedContextIds
      .map((id) => ctx.store.data.turns.find((turn) => turn.id === id))
      .filter(
        (turn): turn is Turn =>
          Boolean(
            turn &&
              turn.machineId === machine.id &&
              turn.sessionId !== session!.id &&
              turn.status === 'done',
          ),
      )
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));

    const history: Array<{
      role: 'user' | 'assistant';
      content: string;
      mode: Mode;
      permission?: PermissionMode;
    }> = [];
    for (const turn of contextTurns) {
      const assistant = turn.events
        .filter((event) => event.type === 'assistant')
        .map((event) => event.content)
        .join('\n');
      if (!assistant.trim()) continue;
      history.push({ role: 'user', content: turn.userText, mode: turn.mode, permission: turn.permission });
      history.push({ role: 'assistant', content: assistant, mode: turn.mode, permission: turn.permission });
    }
    const sessionHistory = ctx.store.data.messages
      .filter((item) => item.sessionId === session!.id)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(-12)
      .map((item) => ({ role: item.role, content: item.content, mode: item.mode, permission: item.permission }));
    history.push(...sessionHistory);

    const userMessage: ChatMessage = {
      id: crypto.randomUUID(),
      sessionId: session.id,
      role: 'user',
      content: message,
      mode,
      permission,
      createdAt: now(),
    };
    ctx.store.data.messages.push(userMessage);

    const run: RunRecord = {
      id: crypto.randomUUID(),
      sessionId: session.id,
      machineId: machine.id,
      mode,
      permission,
      account: account.credential.username,
      status: 'running',
      startedAt: now(),
    };
    ctx.store.data.runs.push(run);

    const turn: Turn = {
      id: run.id,
      sessionId: session.id,
      machineId: machine.id,
      mode,
      permission,
      account: account.credential.username,
      startedAt: run.startedAt,
      status: 'running',
      userText: message,
      events: [{ type: 'user', content: message, at: run.startedAt }],
    };
    ctx.store.data.turns.push(turn);
    ctx.store.save();

    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const controller = new AbortController();
    activeRuns.set(run.id, controller);

    let timeoutTriggered = false;
    const timeoutTimer = setTimeout(() => {
      timeoutTriggered = true;
      controller.abort();
    }, RUN_TIMEOUT_MS);
    timeoutTimer.unref?.();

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
      sessionId: session.id,
      mode,
      permission,
      account: account.credential.username,
      machineId: machine.id,
      machineName: machine.name,
      provider: provider.name,
    });

    let finalText = '';
    try {
      for await (const event of runAgent({
        runId: run.id,
        machine,
        mode,
        permission,
        account: account.credential.username,
        credential: account.credential,
        secret: account.secret,
        provider,
        apiKey,
        history,
        userText: message,
        ssh: ctx.ssh,
        signal: controller.signal,
        requestApproval: (approval: ApprovalRequest) =>
          new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => {
              pendingApprovals.delete(approval.id);
              resolve(false);
            }, APPROVAL_TIMEOUT_MS);
            pendingApprovals.set(approval.id, (approved) => {
              clearTimeout(timer);
              pendingApprovals.delete(approval.id);
              resolve(approved);
            });
            controller.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                pendingApprovals.delete(approval.id);
                resolve(false);
              },
              { once: true },
            );
          }),
        onAudit: (record) => {
          const toolEvent = {
            type: 'tool' as const,
            id: crypto.randomUUID(),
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
        if (event.type === 'final') finalText = event.content;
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
      run.status = timeoutTriggered ? 'error' : aborted ? 'cancelled' : 'error';
      turn.status = timeoutTriggered ? 'error' : aborted ? 'cancelled' : 'error';
      turn.endedAt = now();
      if (timeoutTriggered) {
        sseSend(reply, 'error', { type: 'error', message: RUN_TIMEOUT_MESSAGE });
      } else if (!aborted) {
        sseSend(reply, 'error', { type: 'error', message: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      clearInterval(heartbeat);
      clearTimeout(timeoutTimer);
      run.endedAt = turn.endedAt ?? now();
      if (finalText) {
        const assistantMessage: ChatMessage = {
          id: crypto.randomUUID(),
          sessionId: session.id,
          role: 'assistant',
          content: finalText,
          mode,
          permission,
          createdAt: now(),
        };
        ctx.store.data.messages.push(assistantMessage);
      }
      session.updatedAt = now();
      ctx.store.save();

      if (turn.status === 'done' && finalText) {
        try {
          archiveTurn(ctx.store, machine, turn);
        } catch (error) {
          console.error('archive turn failed:', error);
        }
      }

      activeRuns.delete(run.id);
      sseSend(reply, 'done', { type: 'done', runId: run.id, status: run.status });
      if (!reply.raw.writableEnded) reply.raw.end();
    }
  });
}
