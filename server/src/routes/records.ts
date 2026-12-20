import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { readRecordDay, readRecordsTree } from '../archive.js';
import type { Turn } from '../types.js';

export async function registerRecordRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.get('/api/records/tree', async () => readRecordsTree(ctx.store));

  app.get('/api/records/day', async (request, reply) => {
    const { machineId, date } = request.query as { machineId?: string; date?: string };
    if (!machineId || !date) return reply.code(400).send({ error: '缺少 machineId 或 date' });
    const doc = readRecordDay(ctx.store, machineId, date);
    if (!doc) return reply.code(404).send({ error: '没有这一天的记录' });
    return doc;
  });

  app.get('/api/records/turns', async (request, reply) => {
    const { runIds } = request.query as { runIds?: string };
    const ids = (runIds ?? '').split(',').map((item) => item.trim()).filter(Boolean);
    if (ids.length === 0) return reply.code(400).send({ error: '缺少 runIds' });
    const turns = ids
      .map((id) => ctx.store.data.turns.find((turn) => turn.id === id))
      .filter((turn): turn is Turn => Boolean(turn));
    return turns;
  });
}
