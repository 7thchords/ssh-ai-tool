import type { SecretStore } from './secrets.js';
import type { SshManager } from './ssh/manager.js';
import type { Store } from './store.js';
import type { Credential, Machine, Mode, Session } from './types.js';

export interface TerminalBinding {
  machineId: string;
  host: string;
  port: number;
  draft?: Session;
  chatId?: string;
}

export interface AppContext {
  terminalBindings?: Map<string, TerminalBinding>;
  store: Store;
  secrets: SecretStore;
  ssh: SshManager;
}

export function now(): string {
  return new Date().toISOString();
}

export function secretKeyForCredential(id: string): string {
  return `cred:${id}`;
}

export function secretKeyForProvider(id: string): string {
  return `provider:${id}`;
}

export function resolveAccount(
  ctx: AppContext,
  machine: Machine,
  mode: Mode | 'ssh',
): { credential: Credential; secret: string } {
  const credentialId = mode === 'ssh' ? machine.credentialSshId :
    mode === 'ro' ? machine.credentialRoId : machine.credentialRwId;
  if (!credentialId && mode === 'ssh') throw new Error('请在机器编辑页配置 SSH 连接账号');
  if (!credentialId) {
    throw new Error(
      mode === 'ro'
        ? `机器「${machine.name}」还没有配置只读账号，请到机器编辑里选择`
        : `机器「${machine.name}」还没有配置读写账号，请到机器编辑里选择`,
    );
  }
  const credential = ctx.store.data.credentials.find((item) => item.id === credentialId);
  if (!credential) throw new Error('关联的账号不存在，请重新选择');
  const secret = ctx.secrets.get(secretKeyForCredential(credential.id));
  if (!secret) throw new Error(`账号 ${credential.username} 的密码或私钥没有保存，请到凭据管理重新填写`);
  return { credential, secret };
}
