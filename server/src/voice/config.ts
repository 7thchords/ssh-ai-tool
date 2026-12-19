import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MODEL_NAME = 'sherpa-onnx-x-asr-480ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05';
export const MODEL_SHA256 = 'fa5f63d618e5a01526e275a358bb7772e403f84808a4769fba52cffd8160bf74';
export const MODEL_URL = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/' + MODEL_NAME + '.tar.bz2';
export const MODEL_ROOT = fileURLToPath(new URL('../../../.tools/speech-models/', import.meta.url));
export const DEFAULT_MODEL_DIR = path.join(MODEL_ROOT, MODEL_NAME);
const PROJECT_DIR = fileURLToPath(new URL('../../../', import.meta.url));

export type VoiceEngineId = 'sherpa-onnx' | 'openai-compatible';

export interface VoiceSettings {
  engine: VoiceEngineId;
  modelDir: string;
  baseUrl: string;
  model: string;
}

export const DEFAULT_SETTINGS: VoiceSettings = {
  engine: 'sherpa-onnx',
  modelDir: '',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-transcribe',
};

export function readVoiceSettings(dataDir: string): VoiceSettings {
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'voice.json'), 'utf8'));
    return validateVoiceSettings({ ...DEFAULT_SETTINGS, ...saved });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_SETTINGS };
    throw new Error('语音设置文件无法读取，请检查 voice.json。');
  }
}

export function validateVoiceSettings(value: unknown): VoiceSettings {
  if (!value || typeof value !== 'object') throw new Error('无效的语音设置');
  const settings = value as Record<string, unknown>;
  if (settings.engine !== 'sherpa-onnx' && settings.engine !== 'openai-compatible') {
    throw new Error('请选择有效的语音引擎');
  }
  const strings = [settings.modelDir, settings.baseUrl, settings.model];
  if (strings.some((item) => typeof item !== 'string' || item.length > 2048)) {
    throw new Error('语音设置格式无效');
  }
  const baseUrl = (settings.baseUrl as string).trim().replace(/\/+$/, '');
  const model = (settings.model as string).trim();
  if (settings.engine === 'openai-compatible') {
    let url: URL;
    try { url = new URL(baseUrl); } catch { throw new Error('请输入有效的语音 API 地址'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !model) {
      throw new Error('请输入有效的 HTTP/HTTPS 语音 API 地址和模型名称');
    }
  }
  return { engine: settings.engine, modelDir: (settings.modelDir as string).trim(), baseUrl, model };
}

export function saveVoiceSettings(dataDir: string, settings: VoiceSettings): void {
  const file = path.join(dataDir, 'voice.json');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(settings, null, 2), 'utf8');
  fs.renameSync(file + '.tmp', file);
}

export interface LocalModel {
  encoder: string;
  decoder: string;
  joiner: string;
  tokens: string;
}

export function resolveModelDir(modelDir: string): string {
  return modelDir ? path.resolve(PROJECT_DIR, modelDir) : DEFAULT_MODEL_DIR;
}

export function resolveLocalModel(modelDir: string): LocalModel {
  const dir = resolveModelDir(modelDir);
  if (!fs.existsSync(dir)) throw new Error('本地语音模型尚未安装，请进入语音设置下载默认模型。');
  const files = fs.readdirSync(dir);
  const find = (prefix: string) => {
    const matches = files.filter((name) => name.startsWith(prefix) && name.endsWith('.onnx'));
    const preferred = matches.find((name) => name === prefix + '.int8.onnx')
      ?? matches.find((name) => name.endsWith('.int8.onnx'))
      ?? matches.find((name) => name === prefix + '.onnx')
      ?? (matches.length === 1 ? matches[0] : undefined);
    if (!preferred) throw new Error('模型目录缺少或含有多个 ' + prefix + ' ONNX 文件，请选择单个流式 Transducer 模型目录。');
    return path.join(dir, preferred);
  };
  const result = { encoder: find('encoder'), decoder: find('decoder'), joiner: find('joiner'), tokens: path.join(dir, 'tokens.txt') };
  for (const file of Object.values(result)) {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile() || fs.statSync(file).size === 0) {
      throw new Error('本地语音模型文件不完整，请重新下载或检查模型目录。');
    }
  }
  return result;
}

export function localModelReady(modelDir: string): boolean {
  try { resolveLocalModel(modelDir); return true; }
  catch { return false; }
}
