export type Mode = 'ro' | 'rw';
export type PermissionMode = 'manual' | 'full';
export type AuthType = 'password' | 'key';

export interface Credential {
  id: string;
  name: string;
  username: string;
  authType: AuthType;
  hasSecret?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Machine {
  id: string;
  name: string;
  host: string;
  port: number;
  credentialRoId?: string;
  credentialRwId?: string;
  credentialSshId?: string;
  sshAccount?: string | null;
  osFamily: string;
  osPretty?: string;
  hostFingerprint?: string;
  notes?: string;
  tags?: string[];
  lastConnectedAt?: string;
  createdAt: string;
  updatedAt: string;
  roAccount?: string | null;
  rwAccount?: string | null;
}

export interface Provider {
  id: string;
  name: string;
  kind: 'deepseek' | 'vllm' | 'custom';
  baseUrl: string;
  model: string;
  temperature: number;
  supportsTools: boolean;
  isDefault: boolean;
  apiKeySet?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ChatMessageRecord {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  mode: Mode;
  permission?: PermissionMode;
  createdAt: string;
}

export interface TargetInfo {
  machineId: string;
  name: string;
  host: string;
  port: number;
  account: string;
}

export interface SessionRecord {
  id: string;
  sshTarget?: { machineId: string; host: string; port: number };
  machineId?: string;
  machineIds?: string[];
  providerId: string;
  machineName?: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export type TurnEvent =
  | { type: 'user'; content: string; at: string }
  | {
      type: 'tool';
      target?: TargetInfo;
      id: string;
      tool: string;
      command: string;
      risk: string;
      approved: boolean | null;
      exitCode?: number | null;
      durationMs?: number;
      output?: string;
      at: string;
    }
  | { type: 'assistant'; content: string; at: string };

export interface Turn {
  id: string;
  sessionId: string;
  machineId?: string;
  targets?: TargetInfo[];
  mode: Mode;
  permission?: PermissionMode;
  account?: string;
  startedAt: string;
  endedAt?: string;
  status: 'running' | 'done' | 'error' | 'cancelled';
  error?: string;
  userText: string;
  missing?: string[];
  events: TurnEvent[];
}

export interface ArchivedTurn extends Turn {
  date?: string;
  continuedFrom?: boolean;
  continuedTo?: boolean;
}

export interface IssueSummary {
  id: string;
  machineId: string;
  sessionId: string;
  date: string;
  summary: string;
  runIds: string[];
  runRefs: Array<{ runId: string; date: string }>;
  createdAt: string;
}

export interface RecordTreeMachine {
  machineId: string;
  machineName: string;
  folder: string;
  dates: Array<{ date: string; turns: number }>;
}
