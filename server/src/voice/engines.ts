import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fetchWithProxy } from '../http.js';
import { resolveLocalModel, type LocalModel, type VoiceSettings } from './config.js';

export const SAMPLE_RATE = 16000;
export const MAX_SECONDS = 125;

// Every engine consumes mono 16 kHz, signed 16-bit PCM, and returns the current or final transcript.
export interface VoiceSession {
  accept(pcm: Buffer): Promise<string>;
  finish(): Promise<string>;
  close(): void;
}

export interface VoiceEngine {
  open(settings: VoiceSettings, apiKey: string): Promise<VoiceSession>;
}

interface WorkerResult { text?: string; error?: string }

class SherpaWorker {
  private child: ChildProcess;
  private pending?: { resolve: (text: string) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
  private closed = false;
  readonly exited: Promise<void>;

  get alive() { return !this.closed && this.child.connected; }
  get idle() { return this.alive && !this.pending; }

  constructor() {
    this.child = fork(new URL('./sherpa-process.cjs', import.meta.url), [], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced',
      execArgv: [],
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    this.exited = new Promise((resolve) => this.child.once('close', () => resolve()));
    this.child.on('message', (message: WorkerResult) => {
      const pending = this.takePending();
      if (!pending) return;
      if (message.error) pending.reject(new Error(message.error));
      else pending.resolve(message.text ?? '');
    });
    this.child.on('error', (error) => this.fail(error));
    this.child.on('exit', () => this.fail(new Error('本地语音识别进程已退出，请检查模型或重新录音。')));
  }

  private takePending() {
    const pending = this.pending;
    this.pending = undefined;
    if (pending) clearTimeout(pending.timer);
    return pending;
  }

  private fail(error: Error) {
    this.takePending()?.reject(error);
    this.close();
  }

  request(msg: object): Promise<string> {
    if (this.closed || !this.child.connected || this.pending) return Promise.reject(new Error('语音识别进程不可用'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new Error('本地语音识别超时')), 30_000);
      this.pending = { resolve, reject, timer };
      try {
        this.child.send(msg, (error) => { if (error) this.fail(error); });
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.takePending()?.reject(new Error('语音识别已取消'));
    this.child.kill();
  }
}

interface CachedWorker {
  worker: SherpaWorker;
  key: string;
  busy: boolean;
  ready: Promise<void>;
}

/**
 * Keep one initialized recognizer in memory. Each recording owns a fresh stream;
 * concurrent recordings, if any, lease a separate worker.
 */
export class SherpaEngine implements VoiceEngine {
  private workers = new Set<CachedWorker>();
  private model?: LocalModel;
  private key?: string;
  private disposed = false;

  private create(model: LocalModel, key: string, busy: boolean): CachedWorker {
    const worker = new SherpaWorker();
    const entry = {
      worker, key, busy,
      ready: worker.request({ type: 'load', model }).then(() => undefined),
    };
    this.workers.add(entry);
    void entry.ready.catch(() => worker.close());
    void worker.exited.then(() => this.workers.delete(entry));
    return entry;
  }

  /** Call after startup and settings/model updates. Failure will be retried on demand. */
  prewarm(settings: VoiceSettings): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.model = undefined;
    this.key = undefined;
    if (settings.engine === 'sherpa-onnx') {
      try {
        this.model = resolveLocalModel(settings.modelDir);
        this.key = JSON.stringify(this.model);
      } catch {
        // Model may not have been downloaded yet.
      }
    }
    for (const entry of this.workers) {
      if (!entry.busy && entry.key !== this.key) entry.worker.close();
    }
    if (!this.model || !this.key) return Promise.resolve();
    const existing = [...this.workers].find((entry) => entry.key === this.key && entry.worker.alive);
    return existing ? existing.ready : this.create(this.model, this.key, false).ready;
  }

  async open(settings: VoiceSettings): Promise<VoiceSession> {
    if (this.disposed) throw new Error('语音识别服务已关闭');
    const model = resolveLocalModel(settings.modelDir);
    const key = JSON.stringify(model);
    // Claim the initialized or still-loading worker synchronously before awaiting.
    this.model = model;
    this.key = key;
    for (const old of this.workers) {
      if (!old.busy && old.key !== key) old.worker.close();
    }
    let entry = [...this.workers].find((item) => !item.busy && item.key === key && item.worker.alive);
    if (entry) entry.busy = true;
    else entry = this.create(model, key, true);
    const lease = entry;
    const worker = lease.worker;
    try {
      await lease.ready;
      await worker.request({ type: 'start' });
    } catch (error) {
      worker.close();
      throw error;
    }

    let closed = false;
    const request = async (message: object) => {
      if (closed) throw new Error('语音识别会话已结束');
      try { return await worker.request(message); }
      catch (error) { worker.close(); throw error; }
    };
    return {
      accept: (pcm) => request({ type: 'audio', pcm }),
      finish: () => request({ type: 'finish' }),
      close: () => {
        if (closed) return;
        closed = true;
        this.release(lease);
      },
    };
  }

  private release(entry: CachedWorker): void {
    const spare = [...this.workers].some((item) =>
      item !== entry && !item.busy && item.key === entry.key && item.worker.alive,
    );
    if (this.disposed || entry.key !== this.key || spare || !entry.worker.idle) {
      entry.worker.close();
      // A cancelled in-flight request cannot safely be reused. Recover the cache asynchronously.
      if (!this.disposed && entry.key === this.key && this.model &&
          ![...this.workers].some((item) => item.key === this.key && item.worker.alive)) {
        const replacement = this.create(this.model, entry.key, false);
        void replacement.ready.catch(() => undefined);
      }
      return;
    }
    entry.ready = entry.worker.request({ type: 'reset' }).then(() => undefined);
    void entry.ready.catch(() => entry.worker.close());
    entry.busy = false;
  }

  async clear(): Promise<void> {
    this.model = undefined;
    this.key = undefined;
    const workers = [...this.workers];
    for (const entry of workers) entry.worker.close();
    await Promise.all(workers.map((entry) => entry.worker.exited));
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.clear();
  }
}

export function pcmToWave(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(pcm.length + 36, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

const cloudEngine: VoiceEngine = {
  async open(settings, apiKey) {
    const chunks: Buffer[] = [];
    const controller = new AbortController();
    return {
      async accept(pcm) { chunks.push(pcm); return ''; },
      async finish() {
        if (!chunks.length) return '';
        const boundary = 'ssh-ai-' + randomUUID();
        const wave = pcmToWave(Buffer.concat(chunks));
        const body = Buffer.concat([
          Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="model"\r\n\r\n' + settings.model + '\r\n'),
          Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="voice.wav"\r\nContent-Type: audio/wav\r\n\r\n'),
          wave,
          Buffer.from('\r\n--' + boundary + '--\r\n'),
        ]);
        const endpoint = settings.baseUrl.endsWith('/audio/transcriptions')
          ? settings.baseUrl : settings.baseUrl + '/audio/transcriptions';
        const response = await fetchWithProxy(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'multipart/form-data; boundary=' + boundary,
            ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : {}),
          },
          body,
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]),
        });
        if (!response.ok) throw new Error('语音 API 请求失败（HTTP ' + response.status + '）');
        const result = await response.json();
        if (typeof result.text !== 'string') throw new Error('语音 API 未返回有效的 text 字段');
        return result.text.trim();
      },
      close() { controller.abort(); chunks.length = 0; },
    };
  },
};

export function createVoiceEngines() {
  return { 'sherpa-onnx': new SherpaEngine(), 'openai-compatible': cloudEngine };
}
