import { useEffect, useRef, useState } from 'react';
import { api } from '../api';

export type VoiceStatus = 'idle' | 'starting' | 'recording' | 'finishing';
export type VoiceEngine = 'sherpa-onnx' | 'openai-compatible';

interface Recording {
  id?: string;
  stream?: MediaStream;
  context?: AudioContext;
  node?: AudioWorkletNode;
  source?: MediaStreamAudioSourceNode;
  abort: AbortController;
  queue: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  flush?: () => void;
  finishing: boolean;
  onComplete: (text: string) => void;
}

const RECORDING_LIMIT_MS = 120_000;

function base64(buffer: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)));
}

function stopMicrophone(run: Recording) {
  run.stream?.getTracks().forEach((track) => track.stop());
  run.source?.disconnect();
  run.node?.disconnect();
  if (run.context && run.context.state !== 'closed') void run.context.close().catch(() => {});
  clearTimeout(run.timer);
}

function dispose(run: Recording) {
  run.abort.abort();
  run.flush?.();
  stopMicrophone(run);
  if (run.id) void api('/api/voice/sessions/' + run.id, { method: 'DELETE' }).catch(() => {});
}

function describeError(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError') return '无法访问麦克风，请在 Windows 隐私设置中允许麦克风访问。';
    if (error.name === 'NotFoundError') return '没有找到可用的麦克风。';
    if (error.name === 'NotReadableError') return '无法使用麦克风，请检查设备或其他录音应用。';
  }
  return error instanceof Error ? error.message : String(error);
}

export function useVoiceInput() {
  const [status, setStatus] = useState<VoiceStatus>('idle');
  const [engine, setEngine] = useState<VoiceEngine>('sherpa-onnx');
  const [partial, setPartial] = useState('');
  const [error, setError] = useState('');
  const current = useRef<Recording | null>(null);

  function end(run: Recording, message = '') {
    if (current.current !== run) return;
    current.current = null;
    dispose(run);
    setPartial('');
    setStatus('idle');
    if (message) setError(message);
  }

  function cancel() {
    const run = current.current;
    if (run) end(run);
  }

  function fail(run: Recording, reason: unknown) {
    end(run, describeError(reason));
  }

  useEffect(() => () => {
    if (current.current) {
      dispose(current.current);
      current.current = null;
    }
  }, []);

  async function stop() {
    const run = current.current;
    if (!run?.node || run.finishing) return;
    run.finishing = true;
    setStatus('finishing');
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('麦克风录音结束超时')), 2000);
        run.flush = () => { clearTimeout(timer); resolve(); };
        run.node!.port.postMessage('flush');
      });
      stopMicrophone(run);
      await run.queue;
      if (current.current !== run) return;
      const result = await api<{ text: string }>('/api/voice/sessions/' + run.id + '/finish', {
        method: 'POST', signal: run.abort.signal,
      });
      if (current.current !== run) return;
      run.id = undefined;
      if (result.text.trim()) {
        run.onComplete(result.text.trim());
        end(run);
      } else {
        end(run, '没有识别到有效的语音，请再试一次。');
      }
    } catch (reason) {
      fail(run, reason);
    }
  }

  async function start(onComplete: (text: string) => void) {
    if (current.current) return;
    const run: Recording = {
      abort: new AbortController(), queue: Promise.resolve(), finishing: false, onComplete,
    };
    current.current = run;
    setError('');
    setPartial('');
    setStatus('starting');
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext || !window.AudioWorkletNode) {
        throw new Error('当前运行环境不支持麦克风录音。');
      }
      // Initialize audio during the user gesture, then load the model before opening the microphone.
      run.context = new AudioContext({ sampleRate: 16000 });
      await run.context.resume();
      if (run.context.sampleRate !== 16000) throw new Error('当前音频设备不支持 16 kHz 语音输入');
      await run.context.audioWorklet.addModule('/voice-recorder.js');
      if (current.current !== run) return;

      const session = await api<{ id: string; engine: VoiceEngine }>('/api/voice/sessions', { method: 'POST' });
      if (current.current !== run) {
        void api('/api/voice/sessions/' + session.id, { method: 'DELETE' }).catch(() => {});
        return;
      }
      run.id = session.id;
      setEngine(session.engine);

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (current.current !== run) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      run.stream = stream;
      run.source = run.context.createMediaStreamSource(stream);
      run.node = new AudioWorkletNode(run.context, 'voice-recorder', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      run.node.port.onmessage = ({ data }) => {
        if (current.current !== run) return;
        if (data.type === 'flushed') {
          run.flush?.();
          return;
        }
        if (data.type !== 'audio') return;
        const pcm = base64(data.buffer);
        run.queue = run.queue.then(async () => {
          if (current.current !== run) return;
          const result = await api<{ text: string }>('/api/voice/sessions/' + run.id + '/audio', {
            method: 'POST', body: JSON.stringify({ pcm }), signal: run.abort.signal,
          });
          if (current.current === run) setPartial(result.text);
        }).catch((reason) => fail(run, reason));
      };
      run.node.onprocessorerror = () => fail(run, new Error('麦克风音频处理异常'));
      stream.getTracks().forEach((track) => track.addEventListener('ended', () => {
        if (!run.finishing) fail(run, new Error('麦克风连接已中断'));
      }));
      run.source.connect(run.node);
      // The worklet writes no samples to its output, so microphone audio is not played back.
      run.node.connect(run.context.destination);
      setStatus('recording');
      run.timer = setTimeout(() => void stop(), RECORDING_LIMIT_MS);
    } catch (reason) {
      fail(run, reason);
    }
  }

  return { status, active: status !== 'idle', engine, partial, error, start, stop, cancel, clearError: () => setError('') };
}

export type VoiceInput = ReturnType<typeof useVoiceInput>;

export function appendDictation(draft: string, text: string): string {
  if (!text) return draft;
  return draft && !/\s$/.test(draft) ? draft + '\n' + text : draft + text;
}
