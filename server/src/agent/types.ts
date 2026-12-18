import type { Credential, Machine, Mode, PermissionMode, Provider } from '../types.js';
import type { Risk } from '../ssh/policy.js';

export interface ApprovalRequest {
  id: string;
  tool: string;
  command: string;
  risk: Risk;
  reason: string;
}

export interface AuditRecord {
  runId: string;
  tool: string;
  command: string;
  risk: string;
  approved: boolean | null;
  exitCode?: number | null;
  durationMs?: number;
  outputPreview?: string;
  output?: string;
}

export type AgentEvent =
  | { type: 'meta'; runId: string; mode: Mode; account: string; machineId: string; provider: string }
  | { type: 'step'; index: number }
  | { type: 'token'; text: string }
  | { type: 'tool_call'; id: string; tool: string; command: string; risk: Risk; action: 'allow' | 'approve' | 'deny' }
  | { type: 'approval_required'; id: string; tool: string; command: string; risk: Risk; reason: string }
  | { type: 'approval_result'; id: string; approved: boolean }
  | { type: 'tool_result'; id: string; tool: string; ok: boolean; exitCode: number | null; output: string; durationMs: number }
  | { type: 'final'; content: string }
  | { type: 'error'; message: string };

export interface AgentRunInput {
  runId: string;
  machine: Machine;
  mode: Mode;
  permission?: PermissionMode;
  account: string;
  credential: Credential;
  secret: string;
  provider: Provider;
  apiKey: string;
  history: Array<{ role: 'user' | 'assistant'; content: string; mode?: Mode; permission?: PermissionMode }>;
  userText: string;
  ssh: import('../ssh/manager.js').SshManager;
  signal: AbortSignal;
  requestApproval: (request: ApprovalRequest) => Promise<boolean>;
  onAudit: (record: AuditRecord) => void;
}
