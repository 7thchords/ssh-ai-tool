import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { now, secretKeyForProvider } from '../context.js';
import type { Provider } from '../types.js';
import { fetchWithProxy } from '../http.js';

function buildProvider(body: any, existing?: Provider): Provider {
  const base: Provider = existing ?? {
    id: crypto.randomUUID(),
    name: '',
    kind: 'custom',
    baseUrl: '',
    model: '',
    temperature: 0.2,
    supportsTools: true,
    isDefault: false,
    createdAt: now(),
    updatedAt: now(),
  };
  const name = typeof body.name === 'string' ? body.name.trim() : base.name;
  const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : base.baseUrl;
  const model = typeof body.model === 'string' ? body.model.trim() : base.model;
  if (!name) throw new Error('名称不能为空');
  if (!/^https?:\/\//i.test(baseUrl)) throw new Error('Base URL 必须以 http:// 或 https:// 开头');
  if (!model) throw new Error('模型名不能为空');

  const kind: Provider['kind'] =
    body.kind === 'deepseek' || body.kind === 'vllm' || body.kind === 'custom' ? body.kind : base.kind;
  const temperature = body.temperature === undefined ? base.temperature : Number(body.temperature);
  if (Number.isNaN(temperature) || temperature < 0 || temperature > 2) throw new Error('温度必须在 0-2 之间');

  return {
    ...base,
    name,
    kind,
    baseUrl: baseUrl.replace(/\/+$/, ''),
    model,
    temperature,
    supportsTools: body.supportsTools === undefined ? base.supportsTools : Boolean(body.supportsTools),
    updatedAt: now(),
  };
}

export async function registerProviderRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.get('/api/providers', async () => {
    return ctx.store.data.providers.map((provider) => ({
      ...provider,
      apiKeySet: ctx.secrets.has(secretKeyForProvider(provider.id)),
    }));
  });

  app.post('/api/providers', async (request, reply) => {
    try {
      const provider = buildProvider(request.body ?? {});
      const body = (request.body ?? {}) as any;
      if (body.isDefault === true || ctx.store.data.providers.length === 0) {
        for (const item of ctx.store.data.providers) item.isDefault = false;
        provider.isDefault = true;
      }
      ctx.store.data.providers.push(provider);
      if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
        ctx.secrets.set(secretKeyForProvider(provider.id), body.apiKey.trim());
      }
      ctx.store.save();
      return { ...provider, apiKeySet: ctx.secrets.has(secretKeyForProvider(provider.id)) };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.put('/api/providers/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const provider = ctx.store.data.providers.find((item) => item.id === id);
    if (!provider) return reply.code(404).send({ error: '模型配置不存在' });
    try {
      const body = (request.body ?? {}) as any;
      Object.assign(provider, buildProvider(body, provider));
      if (body.isDefault === true) {
        for (const item of ctx.store.data.providers) item.isDefault = item.id === provider.id;
      }
      if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
        ctx.secrets.set(secretKeyForProvider(provider.id), body.apiKey.trim());
      }
      ctx.store.save();
      return { ...provider, apiKeySet: ctx.secrets.has(secretKeyForProvider(provider.id)) };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.delete('/api/providers/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const index = ctx.store.data.providers.findIndex((item) => item.id === id);
    if (index < 0) return reply.code(404).send({ error: '模型配置不存在' });
    const wasDefault = ctx.store.data.providers[index].isDefault;
    ctx.store.data.providers.splice(index, 1);
    ctx.secrets.delete(secretKeyForProvider(id));
    if (wasDefault && ctx.store.data.providers.length > 0) ctx.store.data.providers[0].isDefault = true;
    ctx.store.save();
    return { ok: true };
  });

  app.post('/api/providers/:id/test', async (request, reply) => {
    const { id } = request.params as { id: string };
    const provider = ctx.store.data.providers.find((item) => item.id === id);
    if (!provider) return reply.code(404).send({ error: '模型配置不存在' });
    const apiKey = ctx.secrets.get(secretKeyForProvider(provider.id)) ?? '';
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    try {
      const response = await fetchWithProxy(`${provider.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: provider.model,
          messages: [{ role: 'user', content: '只回复两个字：收到' }],
          max_tokens: 64,
          stream: false,
        }),
        signal: AbortSignal.timeout(25_000),
      });
      const text = await response.text();
      if (!response.ok) {
        return reply.code(400).send({ ok: false, error: `HTTP ${response.status}: ${text.slice(0, 500)}` });
      }
      let content = '';
      try {
        const json = JSON.parse(text);
        content = json.choices?.[0]?.message?.content ?? '';
      } catch {
        content = text.slice(0, 200);
      }
      return { ok: true, reply: content, latencyMs: undefined };
    } catch (error) {
      const cause = (error as any)?.cause;
      const detail = [error instanceof Error ? error.message : String(error), cause?.code, cause?.message]
        .filter(Boolean)
        .join(' | ');
      return reply.code(400).send({ ok: false, error: detail });
    }
  });
}
