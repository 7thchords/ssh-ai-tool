import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { fetchWithProxy } from '../http.js';
import { DEFAULT_MODEL_DIR, MODEL_NAME, MODEL_ROOT, MODEL_SHA256, MODEL_URL, localModelReady } from './config.js';

const exec = promisify(execFile);

export async function downloadDefaultModel(): Promise<void> {
  if (localModelReady('')) return;
  fs.mkdirSync(MODEL_ROOT, { recursive: true });
  const staged = fs.mkdtempSync(path.join(MODEL_ROOT, 'download-'));
  const archive = path.join(staged, MODEL_NAME + '.tar.bz2');
  try {
    const response = await fetchWithProxy(MODEL_URL, { signal: AbortSignal.timeout(600_000) });
    if (!response.ok || !response.body) throw new Error('下载默认模型失败（HTTP ' + response.status + '）');
    await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(archive));
    const sha = createHash('sha256');
    for await (const chunk of fs.createReadStream(archive)) sha.update(chunk);
    if (sha.digest('hex') !== MODEL_SHA256) throw new Error('模型压缩包校验失败');
    await exec(process.platform === 'win32' ? 'tar.exe' : 'tar', ['-xf', archive, '-C', staged], { windowsHide: true });
    const extracted = path.join(staged, MODEL_NAME);
    if (!localModelReady(extracted)) throw new Error('解压后的模型文件不完整');
    if (fs.existsSync(DEFAULT_MODEL_DIR)) {
      // Preserve any incomplete installation instead of overwriting it.
      fs.renameSync(DEFAULT_MODEL_DIR, DEFAULT_MODEL_DIR + '.backup-' + randomUUID());
    }
    fs.renameSync(extracted, DEFAULT_MODEL_DIR);
  } finally {
    fs.rmSync(staged, { recursive: true, force: true });
  }
}

export function removeDefaultModel(): void {
  if (!fs.existsSync(DEFAULT_MODEL_DIR)) return;
  const info = fs.lstatSync(DEFAULT_MODEL_DIR);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('默认模型路径不是普通目录');
  fs.rmSync(DEFAULT_MODEL_DIR, { recursive: true, force: true });
}
