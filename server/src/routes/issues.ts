import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { now, secretKeyForProvider } from '../context.js';
import { localDateKey, turnDates } from '../archive.js';
import { summarizeTurns } from '../agent/summarize.js';
import type { IssueSummary, Turn } from '../types.js';

function hasEvent(turns: Turn[], type: 'user' | 'assistant'): boolean {
  return turns.some((turn) =>
    turn.events.some((event) => event.type === type && Boolean((event as { content?: string }).content?.trim())),
  );
}

export async function registerIssueRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.get('/api/issues', async (request) => {
    const { machineId } = request.query as { machineId?: string };
    return ctx.store.data.issues
      .filter((issue) => !machineId || issue.machineId === machineId)
      .slice()
      .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt));
  });

  app.get('/api/issues/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const issue = ctx.store.data.issues.find((item) => item.id === id);
    if (!issue) return reply.code(404).send({ error: '问题不存在' });
    return issue;
  });

  app.delete('/api/issues/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const index = ctx.store.data.issues.findIndex((item) => item.id === id);
    if (index < 0) return reply.code(404).send({ error: '问题不存在' });
    ctx.store.data.issues.splice(index, 1);
    ctx.store.save();
    return { ok: true };
  });

  app.post('/api/issues/summarize', async (request, reply) => {
    const body = (request.body ?? {}) as { runIds?: unknown; providerId?: string };
    const runIds = Array.isArray(body.runIds)
      ? [...new Set(body.runIds.filter((item): item is string => typeof item === 'string' && item.trim().length > 0))]
      : [];
    if (runIds.length === 0) return reply.code(400).send({ code: 'EMPTY', error: '请选择至少一条对话' });

    const turns = runIds
      .map((id) => ctx.store.data.turns.find((turn) => turn.id === id))
      .filter((turn): turn is Turn => Boolean(turn));
    if (turns.length !== runIds.length) return reply.code(400).send({ code: 'MISSING', error: '部分对话不存在' });

    const machineIds = new Set(turns.map((turn) => turn.machineId));
    const singleMachine = turns[0]?.machineId;
    if (!singleMachine || machineIds.size > 1) return reply.code(400).send({ code: 'MIXED_MACHINES', error: '不能选择不同机器的对话' });

    const sessionIds = new Set(turns.map((turn) => turn.sessionId));
    if (sessionIds.size > 1) return reply.code(400).send({ code: 'MIXED_SESSIONS', error: '只能选择同一个会话内的连续对话' });

    if (turns.some((turn) => turn.status !== 'done')) {
      return reply.code(400).send({ code: 'INCOMPLETE', error: '所选对话中有未完成的回答' });
    }
    if (!hasEvent(turns, 'user') || !hasEvent(turns, 'assistant')) {
      return reply.code(400).send({ code: 'NEED_USER_AND_AI', error: '至少需要一条用户对话和一条 AI 回答' });
    }

    const sessionId = turns[0].sessionId;
    const sessionTurns = ctx.store.data.turns
      .filter((turn) => turn.sessionId === sessionId)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const indexes = turns
      .map((turn) => sessionTurns.findIndex((item) => item.id === turn.id))
      .filter((index) => index >= 0)
      .sort((a, b) => a - b);
    if (indexes.length !== turns.length || indexes[indexes.length - 1] - indexes[0] + 1 !== turns.length) {
      return reply.code(400).send({ code: 'NOT_CONTIGUOUS', error: '只能选择连续的对话，中间不能跳过' });
    }

    const selected = new Set(runIds);
    const existing = ctx.store.data.issues.filter((issue) => issue.runIds.some((id) => selected.has(id)));
    if (existing.length > 0) {
      return reply.code(409).send({
        code: 'ALREADY_SUMMARIZED',
        error: '所选对话已有汇总',
        issues: existing.map((issue) => ({
          id: issue.id,
          date: issue.date,
          summary: issue.summary,
          machineId: issue.machineId,
        })),
      });
    }

    const session = ctx.store.data.sessions.find((item) => item.id === sessionId);
    const provider =
      (typeof body.providerId === 'string' && ctx.store.data.providers.find((item) => item.id === body.providerId)) ||
      ctx.store.data.providers.find((item) => item.id === session?.providerId) ||
      ctx.store.data.providers.find((item) => item.isDefault) ||
      ctx.store.data.providers[0];
    if (!provider) return reply.code(400).send({ error: '请先在设置里配置模型接口' });
    const apiKey = ctx.secrets.get(secretKeyForProvider(provider.id)) ?? '';
    if (!apiKey && provider.kind === 'deepseek') {
      return reply.code(400).send({ error: '还没有填写 DeepSeek API Key' });
    }

    const orderedTurns = turns.slice().sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    let summary = '';
    try {
      summary = await summarizeTurns(provider, apiKey, orderedTurns);
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }

    const dates = orderedTurns.flatMap((turn) => turnDates(turn)).sort();
    const issue: IssueSummary = {
      id: crypto.randomUUID(),
      machineId: singleMachine,
      sessionId,
      date: dates[0] ?? localDateKey(orderedTurns[0].startedAt),
      summary,
      runIds: orderedTurns.map((turn) => turn.id),
      runRefs: orderedTurns.map((turn) => ({
        runId: turn.id,
        date: turnDates(turn)[0] ?? localDateKey(turn.startedAt),
      })),
      createdAt: now(),
    };

    ctx.store.data.issues.push(issue);
    ctx.store.save();
    return issue;
  });
}
