import type { Credential, Machine, TargetInfo, Mode, PermissionMode, Provider } from '../types.js';
import type { LlmMessage } from './llm.js';
import type { Risk } from '../ssh/policy.js';

export interface ApprovalRequest {
  id: string;
  callId: string;
  target: TargetInfo;
  tool: string;
  command: string;
  risk: Risk;
  reason: string;
}

export interface AuditRecord {
  target?: TargetInfo;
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
  | { type: 'step'; index: number }
  | { type: 'token'; text: string }
  | { type: 'tool_call'; target?: TargetInfo; id: string; tool: string; command: string; risk: Risk; action: 'allow' | 'approve' | 'deny' }
  | ({ type: 'approval_required' } & ApprovalRequest)
  | { type: 'approval_result'; id: string; approved: boolean }
  | { type: 'tool_result'; target?: TargetInfo; id: string; tool: string; ok: boolean; exitCode: number | null; output: string; durationMs: number }
  | { type: 'final'; content: string; missing?: string[] }
  | { type: 'error'; message: string };

export interface AgentTarget {
  machine: Machine;
  info: TargetInfo;
  resolve: () => { credential: Credential; secret: string };
}

export interface AgentRunInput {
  runId: string;
  targets: AgentTarget[];
  requireMachineId: boolean;
  mode: Mode;
  permission?: PermissionMode;
  provider: Provider;
  apiKey: string;
  history: LlmMessage[];
  lookupHistory: (args: Record<string, unknown>) => string;
  userText: string;
  ssh: import('../ssh/manager.js').SshManager;
  signal: AbortSignal;
  requestApproval: (request: ApprovalRequest) => Promise<boolean>;
  onAudit: (record: AuditRecord) => void;
}
