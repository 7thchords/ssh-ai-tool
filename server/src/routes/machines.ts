import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { now, resolveAccount } from '../context.js';
import type { Machine, Mode, OsFamily } from '../types.js';

function parseOsRelease(text: string): { osFamily: OsFamily; osPretty: string } {
  const id = (text.match(/^ID="?([^"\n]+)"?/m)?.[1] ?? '').trim().toLowerCase();
  const pretty = (text.match(/^PRETTY_NAME="?([^"\n]+)"?/m)?.[1] ?? id).trim();
  let osFamily: OsFamily = 'unknown';
  if (id === 'ubuntu') osFamily = 'ubuntu';
  else if (id === 'debian') osFamily = 'debian';
  else if (id === 'centos') osFamily = 'centos';
  else if (['rhel', 'rocky', 'almalinux', 'fedora', 'ol', 'oracle', 'cloudlinux'].includes(id)) osFamily = 'rhel';
  return { osFamily, osPretty: pretty };
}

function asMachine(ctx: AppContext, body: any, existing?: Machine): Machine {
  const base: Machine = existing ?? {
    id: crypto.randomUUID(),
    name: '',
    host: '',
    port: 22,
    osFamily: 'unknown',
    createdAt: now(),
    updatedAt: now(),
  };
  const name = typeof body.name === 'string' ? body.name.trim() : base.name;
  const host = typeof body.host === 'string' ? body.host.trim() : base.host;
  if (!name) throw new Error('机器名称不能为空');
  if (!host) throw new Error('主机地址不能为空');
  const port = body.port === undefined ? base.port : Number(body.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须是 1-65535 的整数');

  if (body.tags !== undefined && (!Array.isArray(body.tags) || body.tags.some((tag: unknown) => typeof tag !== 'string'))) {
    throw new Error('机器标签必须是文本列表');
  }
  if (body.credentialSshId != null && !ctx.store.data.credentials.some((c) => c.id === body.credentialSshId)) {
    throw new Error('SSH 连接账号不存在，请重新选择');
  }
  const tags: string[] = body.tags ?? base.tags ?? [];

  return {
    ...base,
    tags: [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))],
    name,
    host,
    port,
    credentialRoId: body.credentialRoId === null ? undefined : (body.credentialRoId ?? base.credentialRoId),
    credentialSshId: body.credentialSshId === null ? undefined : (body.credentialSshId ?? base.credentialSshId),
    credentialRwId: body.credentialRwId === null ? undefined : (body.credentialRwId ?? base.credentialRwId),
    notes: typeof body.notes === 'string' ? body.notes : base.notes,
    updatedAt: now(),
  };
}

export async function registerMachineRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.get('/api/machines', async () => {
    const credentials = new Map(ctx.store.data.credentials.map((item) => [item.id, item]));
    return ctx.store.data.machines.map((machine) => ({
      ...machine,
      roAccount: machine.credentialRoId ? credentials.get(machine.credentialRoId)?.username ?? null : null,
      sshAccount: credentials.get(machine.credentialSshId ?? '')?.username ?? null,
      rwAccount: machine.credentialRwId ? credentials.get(machine.credentialRwId)?.username ?? null : null,
    }));
  });

  app.post('/api/machines', async (request, reply) => {
    try {
      const machine = asMachine(ctx, request.body ?? {});
      ctx.store.data.machines.push(machine);
      ctx.store.save();
      return machine;
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.put('/api/machines/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const machine = ctx.store.data.machines.find((item) => item.id === id);
    if (!machine) return reply.code(404).send({ error: '机器不存在' });
    try {
      const updated = asMachine(ctx, request.body ?? {}, machine);
      Object.assign(machine, updated);
      ctx.store.save();
      return machine;
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.delete('/api/machines/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const index = ctx.store.data.machines.findIndex((item) => item.id === id);
    if (index < 0) return reply.code(404).send({ error: '机器不存在' });
    ctx.ssh.close(id, 'ro');
    ctx.ssh.close(id, 'rw');
    ctx.store.data.machines.splice(index, 1);
    ctx.store.save();
    return { ok: true };
  });

  app.post('/api/machines/:id/reset-fingerprint', async (request, reply) => {
    const { id } = request.params as { id: string };
    const machine = ctx.store.data.machines.find((item) => item.id === id);
    if (!machine) return reply.code(404).send({ error: '机器不存在' });
    machine.hostFingerprint = undefined;
    machine.updatedAt = now();
    ctx.store.save();
    return { ok: true };
  });

  app.post('/api/machines/:id/test', async (request, reply) => {
    const { id } = request.params as { id: string };
    const machine = ctx.store.data.machines.find((item) => item.id === id);
    if (!machine) return reply.code(404).send({ error: '机器不存在' });
    const body = (request.body ?? {}) as { mode?: Mode };
    const mode: Mode = body.mode === 'ro' ? 'ro' : 'rw';

    let account;
    try {
      account = resolveAccount(ctx, machine, mode);
    } catch (error) {
      return reply.code(400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }

    const started = Date.now();
    try {
      const result = await ctx.ssh.run(
        machine,
        mode,
        account.credential,
        account.secret,
        'cat /etc/os-release 2>/dev/null; echo "---AI-SPLIT---"; uname -srm',
        20_000,
        undefined,
        'dedicated',
      );
      if (result.timedOut) throw new Error('机器连接测试超时，请重试');
      if (result.code !== 0 && !result.stdout.trim()) {
        throw new Error(result.stderr.trim() || `命令退出码 ${result.code}`);
      }
      const [osPart] = result.stdout.split('---AI-SPLIT---');
      const os = parseOsRelease(osPart ?? '');
      machine.osFamily = os.osFamily;
      machine.osPretty = os.osPretty;
      machine.lastConnectedAt = now();
      machine.updatedAt = now();
      ctx.store.save();
      return {
        ok: true,
        mode,
        account: account.credential.username,
        osFamily: os.osFamily,
        osPretty: os.osPretty,
        uname: (result.stdout.split('---AI-SPLIT---')[1] ?? '').trim(),
        latencyMs: Date.now() - started,
      };
    } catch (error) {
      return reply
        .code(400)
        .send({ ok: false, error: error instanceof Error ? error.message : String(error), latencyMs: Date.now() - started });
    }
  });
}
