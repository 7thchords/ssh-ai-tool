import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { now, secretKeyForCredential } from '../context.js';
import type { AuthType, Credential } from '../types.js';

function field(body: any, name: string): string {
  const value = body?.[name];
  return typeof value === 'string' ? value.trim() : '';
}

export async function registerCredentialRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.get('/api/credentials', async () => {
    return ctx.store.data.credentials.map((credential) => ({
      ...credential,
      hasSecret: ctx.secrets.has(secretKeyForCredential(credential.id)),
    }));
  });

  app.post('/api/credentials', async (request, reply) => {
    const body = (request.body ?? {}) as any;
    const username = field(body, 'username');
    const authType: AuthType = body.authType === 'key' ? 'key' : 'password';
    const secret = typeof body.secret === 'string' ? body.secret : '';
    if (!username) return reply.code(400).send({ error: '登录用户名不能为空' });
    if (!secret) return reply.code(400).send({ error: authType === 'key' ? '请填写私钥内容' : '请填写密码' });

    const credential: Credential = {
      id: crypto.randomUUID(),
      name: field(body, 'name') || username,
      username,
      authType,
      createdAt: now(),
      updatedAt: now(),
    };
    ctx.store.data.credentials.push(credential);
    ctx.secrets.set(secretKeyForCredential(credential.id), secret);
    ctx.store.save();
    return { ...credential, hasSecret: true };
  });

  app.put('/api/credentials/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const credential = ctx.store.data.credentials.find((item) => item.id === id);
    if (!credential) return reply.code(404).send({ error: '凭据不存在' });
    const body = (request.body ?? {}) as any;
    const name = field(body, 'name') || credential.name;
    const username = field(body, 'username') || credential.username;
    const authType: AuthType = body.authType === 'key' ? 'key' : body.authType === 'password' ? 'password' : credential.authType;

    credential.name = name;
    credential.username = username;
    credential.authType = authType;
    credential.updatedAt = now();
    if (typeof body.secret === 'string' && body.secret.length > 0) {
      ctx.secrets.set(secretKeyForCredential(credential.id), body.secret);
    }
    ctx.store.save();
    return { ...credential, hasSecret: ctx.secrets.has(secretKeyForCredential(credential.id)) };
  });

  app.delete('/api/credentials/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const index = ctx.store.data.credentials.findIndex((item) => item.id === id);
    if (index < 0) return reply.code(404).send({ error: '凭据不存在' });
    for (const machine of ctx.store.data.machines) {
      if (machine.credentialRoId === id) machine.credentialRoId = undefined;
      if (machine.credentialRwId === id) machine.credentialRwId = undefined;
      if (machine.credentialSshId === id) machine.credentialSshId = undefined;
    }
    ctx.store.data.credentials.splice(index, 1);
    ctx.secrets.delete(secretKeyForCredential(id));
    ctx.store.save();
    return { ok: true };
  });
}
