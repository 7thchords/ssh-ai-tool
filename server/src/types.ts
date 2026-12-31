export type Mode = 'ro' | 'rw';
export type PermissionMode = 'manual' | 'full';
export type AuthType = 'password' | 'key';
export type OsFamily = 'ubuntu' | 'debian' | 'rhel' | 'centos' | 'unknown';

export interface Credential {
  id: string;
  name: string;
  username: string;
  authType: AuthType;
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
  osFamily: OsFamily;
  osPretty?: string;
  hostFingerprint?: string;
  notes?: string;
  tags?: string[];
  createdAt: string;
  updatedAt: string;
  lastConnectedAt?: string;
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
  createdAt: string;
  updatedAt: string;
}

export interface TargetInfo {
  machineId: string;
  name: string;
  host: string;
  port: number;
  account: string;
}

export interface Session {
  id: string;
  sshTarget?: { machineId: string; host: string; port: number };
  machineId?: string;
  machineIds?: string[];
  requiresExplicitTarget?: boolean;
  memory?: { throughId: string; summary: string };
  providerId: string;
  machineName?: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface ChatMessage {
  targets?: TargetInfo[];
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  mode: Mode;
  permission?: PermissionMode;
  createdAt: string;
}

export interface RunRecord {
  id: string;
  sessionId: string;
  machineId?: string;
  targets?: TargetInfo[];
  mode: Mode;
  permission?: PermissionMode;
  account?: string;
  status: 'running' | 'done' | 'error' | 'cancelled';
  startedAt: string;
  endedAt?: string;
}

export interface ToolCallRecord {
  target?: TargetInfo;
  id: string;
  runId: string;
  tool: string;
  command: string;
  risk: string;
  approved: boolean | null;
  exitCode?: number;
  durationMs?: number;
  outputPreview?: string;
  createdAt: string;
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

export interface DbShape {
  machines: Machine[];
  credentials: Credential[];
  providers: Provider[];
  sessions: Session[];
  messages: ChatMessage[];
  runs: RunRecord[];
  toolCalls: ToolCallRecord[];
  turns: Turn[];
  issues: IssueSummary[];
}
