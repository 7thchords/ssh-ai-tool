import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { AppContext } from '../context.js';
import { DEFAULT_MODEL_DIR, localModelReady, readVoiceSettings, resolveModelDir, saveVoiceSettings, validateVoiceSettings } from '../voice/config.js';
import { downloadDefaultModel, removeDefaultModel } from '../voice/model-manager.js';
import { MAX_SECONDS, SAMPLE_RATE, createVoiceEngines, type VoiceSession } from '../voice/engines.js';

const SECRET = 'voice:apiKey';
const MAX_BYTES = SAMPLE_RATE * 2 * MAX_SECONDS;
const IDLE_MS = 90_000;

interface Recording {
  session: VoiceSession;
  size: number;
  busy: boolean;
  timer: NodeJS.Timeout;
}

function errorResponse(reply: FastifyReply, error: unknown, status = 400) {
  return reply.code(status).send({ error: error instanceof Error ? error.message : String(error) });
}

export async function registerVoiceRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const recordings = new Map<string, Recording>();
  const voiceEngines = createVoiceEngines();
  const sherpa = voiceEngines['sherpa-onnx'];
  let opening = 0;
  let modelOperation = false;

  function warmLocal() {
    if (modelOperation) return;
    try {
      void sherpa.prewarm(readVoiceSettings(ctx.store.dir)).catch((error) => {
        app.log.warn({ err: error }, '本地语音模型预热失败，录音时会重试');
      });
    } catch (error) {
      app.log.warn({ err: error }, '无法预热语音模型');
    }
  }

  function close(id: string) {
    const entry = recordings.get(id);
    if (!entry) return;
    recordings.delete(id);
    clearTimeout(entry.timer);
    entry.session.close();
  }

  function settingsView() {
    const settings = readVoiceSettings(ctx.store.dir);
    return {
      ...settings,
      resolvedModelDir: resolveModelDir(settings.modelDir),
      defaultModelDir: DEFAULT_MODEL_DIR,
      localReady: localModelReady(settings.modelDir),
      defaultReady: localModelReady(''),
      apiKeySet: ctx.secrets.has(SECRET),
    };
  }

  app.get('/api/voice/settings', async (_request, reply) => {
    try { return settingsView(); }
    catch (error) { return errorResponse(reply, error); }
  });

  app.put('/api/voice/settings', async (request, reply) => {
    try {
      const body = request.body as Record<string, unknown> | null;
      const settings = validateVoiceSettings(body);
      const apiKey = body?.apiKey;
      if (apiKey !== undefined && (typeof apiKey !== 'string' || apiKey.length > 8192)) throw new Error('API Key 格式无效');
      if (apiKey) ctx.secrets.set(SECRET, apiKey.trim());
      else if (body?.clearApiKey === true) ctx.secrets.delete(SECRET);
      saveVoiceSettings(ctx.store.dir, settings);
      warmLocal();
      return settingsView();
    } catch (error) { return errorResponse(reply, error); }
  });

  app.post('/api/voice/models/default/download', async (_request, reply) => {
    if (modelOperation || recordings.size || opening) return errorResponse(reply, new Error('请先结束语音识别及模型操作'), 409);
    modelOperation = true;
    try {
      await sherpa.clear();
      await downloadDefaultModel();
      return settingsView();
    } catch (error) { return errorResponse(reply, error); }
    finally { modelOperation = false; warmLocal(); }
  });

  app.delete('/api/voice/models/default', async (_request, reply) => {
    if (modelOperation || recordings.size || opening) return errorResponse(reply, new Error('请先结束语音识别及模型操作'), 409);
    modelOperation = true;
    try {
      await sherpa.clear();
      removeDefaultModel();
      return settingsView();
    } catch (error) { return errorResponse(reply, error); }
    finally { modelOperation = false; warmLocal(); }
  });

  app.post('/api/voice/sessions', async (_request, reply) => {
    if (modelOperation) return errorResponse(reply, new Error('模型操作正在进行，请稍后录音'), 409);
    if (recordings.size + opening >= 2) return errorResponse(reply, new Error('已有语音识别任务，请先结束录音'), 409);
    opening++;
    try {
      const settings = readVoiceSettings(ctx.store.dir);
      const session = await voiceEngines[settings.engine].open(settings, ctx.secrets.get(SECRET) ?? '');
      const id = randomUUID();
      const timer = setTimeout(() => close(id), IDLE_MS);
      timer.unref();
      recordings.set(id, { session, timer, size: 0, busy: false });
      return { id, engine: settings.engine };
    } catch (error) { return errorResponse(reply, error); }
    finally { opening--; }
  });

  app.post('/api/voice/sessions/:id/audio', async (request, reply) => {
    const { id } = request.params as { id: string };
    const entry = recordings.get(id);
    if (!entry) return errorResponse(reply, new Error('录音已结束或已过期'), 404);
    if (entry.busy) return errorResponse(reply, new Error('上一段音频还在识别'), 409);
    const body = request.body as { pcm?: unknown } | null;
    if (typeof body?.pcm !== 'string' || body.pcm.length > 100_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body.pcm)) {
      return errorResponse(reply, new Error('无效的音频数据'));
    }
    const pcm = Buffer.from(body.pcm, 'base64');
    if (!pcm.length || pcm.length % 2 || entry.size + pcm.length > MAX_BYTES) {
      close(id);
      return errorResponse(reply, new Error('录音过长或音频格式错误'));
    }
    entry.size += pcm.length;
    entry.busy = true;
    entry.timer.refresh();
    try { return { text: await entry.session.accept(pcm) }; }
    catch (error) { close(id); return errorResponse(reply, error); }
    finally { entry.busy = false; }
  });

  app.post('/api/voice/sessions/:id/finish', async (request, reply) => {
    const { id } = request.params as { id: string };
    const entry = recordings.get(id);
    if (!entry) return errorResponse(reply, new Error('录音已结束或已过期'), 404);
    if (entry.busy) return errorResponse(reply, new Error('上一段音频还在识别'), 409);
    entry.busy = true;
    entry.timer.refresh();
    try { return { text: entry.size ? await entry.session.finish() : '' }; }
    catch (error) { return errorResponse(reply, error); }
    finally { close(id); }
  });

  app.delete('/api/voice/sessions/:id', async (request) => {
    close((request.params as { id: string }).id);
    return { ok: true };
  });

  app.addHook('onReady', async () => { warmLocal(); });
  app.addHook('onClose', async () => {
    const disposing = sherpa.dispose();
    for (const id of recordings.keys()) close(id);
    await disposing;
  });
}
