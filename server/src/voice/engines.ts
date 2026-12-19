import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fetchWithProxy } from '../http.js';
import { resolveLocalModel, type VoiceSettings } from './config.js';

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

class SherpaSession implements VoiceSession {
  private child: ChildProcess;
  private pending?: { resolve: (text: string) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
  private closed = false;

  constructor() {
    this.child = fork(new URL('./sherpa-process.cjs', import.meta.url), [], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced',
      execArgv: [],
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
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
      this.child.send(msg, (error) => { if (error) this.fail(error); });
    });
  }

  accept(pcm: Buffer) { return this.request({ type: 'audio', pcm }); }
  finish() { return this.request({ type: 'finish' }); }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.takePending()?.reject(new Error('语音识别已取消'));
    this.child.kill();
  }
}

const sherpaEngine: VoiceEngine = {
  async open(settings) {
    const model = resolveLocalModel(settings.modelDir);
    const session = new SherpaSession();
    try {
      await session.request({ type: 'start', model });
      return session;
    } catch (error) {
      session.close();
      throw error;
    }
  },
};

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

export const voiceEngines: Record<VoiceSettings['engine'], VoiceEngine> = {
  'sherpa-onnx': sherpaEngine,
  'openai-compatible': cloudEngine,
};
