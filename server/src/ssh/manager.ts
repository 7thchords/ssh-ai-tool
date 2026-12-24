import crypto from 'node:crypto';
import { Client } from 'ssh2';
import type { SFTPWrapper } from 'ssh2';
import type { Credential, Machine, Mode } from '../types.js';

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
}

interface PoolEntry {
  key: string;
  client: Client;
  idleTimer?: NodeJS.Timeout;
  busy: boolean;
  fingerprint: string;
  endpoint: string;
}

const IDLE_MS = 45_000;
const configuredTimeout = Number(process.env.SSH_AI_COMMAND_TIMEOUT_MS);
export const SSH_OPERATION_TIMEOUT_MS =
  Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 5 * 60_000;
const MAX_OUTPUT = 64_000;

class SshTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`单次 SSH 操作超时（${timeoutMs / 1000} 秒），已关闭连接。远端后台任务状态需核实。`);
  }
}

export function sshOptions(machine: Machine, credential: Credential, secret: string) {
  return {
    host: machine.host,
    port: machine.port,
    username: credential.username,
    ...(credential.authType === 'password' ? { password: secret } : { privateKey: secret }),
    readyTimeout: 15_000,
    keepaliveInterval: 15_000,
  };
}

export function fingerprintOf(key: Buffer): string {
  return `SHA256:${crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

export class SshManager {
  private pool = new Set<PoolEntry>();

  constructor(private hooks: {
    onFingerprint?: (machineId: string, fingerprint: string) => void;
    idleMs?: number;
  } = {}) {}

  private poolKey(machineId: string, mode: Mode): string {
    return `${machineId}:${mode}`;
  }

  private closeEntry(entry: PoolEntry, abort = false): void {
    clearTimeout(entry.idleTimer);
    this.pool.delete(entry);
    try {
      if (abort) entry.client.destroy();
      else entry.client.end();
    } catch {
      /* connection already closed */
    }
  }

  // Each operation leases an idle connection or creates a separate one.
  // A timeout or cancellation can therefore close its own connection safely.
  private async withClient<T>(
    machine: Machine, mode: Mode, credential: Credential, secret: string,
    timeoutMs: number, userSignal: AbortSignal | undefined,
    operation: (client: Client, signal: AbortSignal) => Promise<T>,
    connection: 'pooled' | 'dedicated' = 'pooled',
  ): Promise<T> {
    userSignal?.throwIfAborted();
    const key = this.poolKey(machine.id, mode);
    const endpoint = JSON.stringify([machine.host, machine.port, credential.id, credential.username,
      credential.authType, credential.updatedAt, crypto.createHash('sha256').update(secret).digest('hex')]);

    let entry = connection === 'dedicated' ? undefined : [...this.pool].find((candidate) =>
      candidate.key === key && !candidate.busy && candidate.endpoint === endpoint &&
      (!machine.hostFingerprint || candidate.fingerprint === machine.hostFingerprint),
    );
    const needsConnect = !entry;
    if (!entry) {
      const client = new Client();
      entry = { key, client, busy: true, fingerprint: '', endpoint };
      this.pool.add(entry);
      const created = entry;
      client.on('error', () => { /* active operations receive errors through their listener */ });
      client.once('close', () => {
        clearTimeout(created.idleTimer);
        this.pool.delete(created);
      });
    }
    const lease = entry;
    const client = lease.client;
    lease.busy = true;
    clearTimeout(lease.idleTimer);

    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new SshTimeoutError(timeoutMs)), timeoutMs);
    const signal = userSignal ? AbortSignal.any([userSignal, timeout.signal]) : timeout.signal;
    let rejectOperation: (error: unknown) => void = () => undefined;
    const interrupted = new Promise<never>((_, reject) => { rejectOperation = reject; });
    const onAbort = () => rejectOperation(signal.reason);
    const onClose = () => rejectOperation(new Error('SSH 连接已断开'));
    const onError = (error: Error) => {
      if (machine.hostFingerprint && /verification failed|Host denied/i.test(error.message)) {
        rejectOperation(new Error(`主机指纹不匹配：期望 ${machine.hostFingerprint}，实际 ${lease.fingerprint || '未知'}。`));
      } else {
        rejectOperation(error);
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
    client.once('close', onClose);
    client.on('error', onError);
    try {
      const work = (async () => {
        signal.throwIfAborted();
        if (needsConnect) {
          await new Promise<void>((resolve) => {
            client.once('ready', resolve);
            client.connect({
              ...sshOptions(machine, credential, secret),
              hostVerifier: (hostKey: Buffer) => {
                lease.fingerprint = fingerprintOf(hostKey);
                if (machine.hostFingerprint && machine.hostFingerprint !== lease.fingerprint) return false;
                this.hooks.onFingerprint?.(machine.id, lease.fingerprint);
                return true;
              },
            });
          });
        }
        signal.throwIfAborted();
        return operation(client, signal);
      })();
      const result = await Promise.race([work, interrupted]);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      this.closeEntry(lease, true);
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      client.removeListener('close', onClose);
      client.removeListener('error', onError);
      if (this.pool.has(lease)) {
        if (connection === 'dedicated') {
          this.closeEntry(lease);
        } else {
          lease.busy = false;
          lease.idleTimer = setTimeout(() => this.closeEntry(lease), this.hooks.idleMs ?? IDLE_MS);
          lease.idleTimer.unref?.();
        }
      }
    }
  }

  async run(
    machine: Machine, mode: Mode, credential: Credential, secret: string, command: string,
    timeoutMs = SSH_OPERATION_TIMEOUT_MS, userSignal?: AbortSignal,
    connection: 'pooled' | 'dedicated' = 'pooled',
  ): Promise<ExecResult> {
    const start = Date.now();
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;
    let code: number | null = null;
    try {
      code = await this.withClient(machine, mode, credential, secret, timeoutMs, userSignal, (client, signal) =>
        new Promise<number | null>((resolve, reject) => {
          client.exec(command, (error, stream) => {
            if (error) return reject(error);
            const stop = () => {
              try { stream.signal('TERM'); } catch { /* unsupported by server */ }
              try { stream.close(); } catch { /* already closed */ }
            };
            if (signal.aborted) {
              stop();
              return reject(signal.reason);
            }
            signal.addEventListener('abort', stop, { once: true });
            stream.on('data', (data: Buffer) => {
              if (stdout.length < MAX_OUTPUT) stdout += data.toString('utf8');
              else truncated = true;
            });
            stream.stderr?.on('data', (data: Buffer) => {
              if (stderr.length < MAX_OUTPUT) stderr += data.toString('utf8');
              else truncated = true;
            });
            stream.once('close', (exitCode: number | null) => {
              signal.removeEventListener('abort', stop);
              resolve(exitCode);
            });
            stream.once('error', (streamError: Error) => {
              signal.removeEventListener('abort', stop);
              reject(streamError);
            });
          });
        }),
        connection,
      );
    } catch (error) {
      if (!(error instanceof SshTimeoutError)) throw error;
      timedOut = true;
      stderr += (stderr ? '\n' : '') + error.message;
    }
    return { stdout, stderr, code, truncated, timedOut, durationMs: Date.now() - start };
  }

  async readFile(
    machine: Machine, mode: Mode, credential: Credential, secret: string, remotePath: string,
    maxBytes = 20_000, userSignal?: AbortSignal, timeoutMs = SSH_OPERATION_TIMEOUT_MS,
  ): Promise<string> {
    return this.withClient(machine, mode, credential, secret, timeoutMs, userSignal, async (client, signal) => {
      const sftp = await this.sftp(client, signal);
      try {
        signal.throwIfAborted();
        return await new Promise<string>((resolve, reject) => {
          const chunks: Buffer[] = [];
          const stream = sftp.createReadStream(remotePath, { end: maxBytes - 1 });
          stream.on('data', (data: Buffer) => chunks.push(data));
          stream.once('error', reject);
          stream.once('end', () => resolve(Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8')));
        });
      } finally {
        sftp.end();
      }
    });
  }

  async writeFile(
    machine: Machine, mode: Mode, credential: Credential, secret: string, remotePath: string,
    content: string, userSignal?: AbortSignal, timeoutMs = SSH_OPERATION_TIMEOUT_MS,
  ): Promise<void> {
    return this.withClient(machine, mode, credential, secret, timeoutMs, userSignal, async (client, signal) => {
      const sftp = await this.sftp(client, signal);
      try {
        signal.throwIfAborted();
        await new Promise<void>((resolve, reject) => {
          sftp.writeFile(remotePath, content, (error) => error ? reject(error) : resolve());
        });
      } finally {
        sftp.end();
      }
    });
  }

  private sftp(client: Client, signal: AbortSignal): Promise<SFTPWrapper> {
    return new Promise((resolve, reject) => {
      client.sftp((error, sftp) => {
        if (error) return reject(error);
        if (signal.aborted) {
          sftp.end();
          return reject(signal.reason);
        }
        resolve(sftp);
      });
    });
  }

  close(machineId: string, mode: Mode): void {
    const key = this.poolKey(machineId, mode);
    for (const entry of this.pool) {
      if (entry.key === key) this.closeEntry(entry, entry.busy);
    }
  }

  closeAll(): void {
    for (const entry of this.pool) this.closeEntry(entry, entry.busy);
  }
}
