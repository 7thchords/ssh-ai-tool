import crypto from 'node:crypto';
import type { AgentEvent, AgentRunInput, ApprovalRequest, AuditRecord } from './types.js';
import type { LlmMessage, StreamResult } from './llm.js';
import { streamChat } from './llm.js';
import { buildSystemPrompt } from './prompt.js';
import { buildTools, TOOL_NAMES } from './tools.js';
import { evaluate, type PolicyDecision, type Risk } from '../ssh/policy.js';

const configuredTimeout = Number(process.env.SSH_AI_RUN_TIMEOUT_MS);
export const RUN_TIMEOUT_MS =
  Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 5 * 60_000;
export const RUN_TIMEOUT_MESSAGE = '单次分析超过 5 分钟，已自动终止';
const MAX_FILE_BYTES = 200_000;

function truncate(text: string, max = 12_000): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max - 3200);
  const tail = text.slice(-3000);
  return `${head}\n\n... [输出过长，已截断 ${text.length - max} 字符] ...\n\n${tail}`;
}

function withDeadline<T>(promise: Promise<T>, deadline: number): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return Promise.reject(new Error(RUN_TIMEOUT_MESSAGE));
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(RUN_TIMEOUT_MESSAGE)), remaining);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function normalizeToolOutput(output: string): string {
  return output
    .replace(/duration_ms: \d+/g, 'duration_ms: #')
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g, '#')
    .replace(/\b\d+(?:\.\d+)?(?:ms|s|m|h|d)\b/g, '#')
    .replace(/\b\d{2}:\d{2}:\d{2}\b/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatExec(result: {
  stdout: string;
  stderr: string;
  code: number | null;
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
}): string {
  const parts = [
    `exit_code: ${result.code ?? 'null'}`,
    `duration_ms: ${result.durationMs}`,
  ];
  if (result.timedOut) parts.push('timeout: true（命令超时被终止）');
  if (result.truncated) parts.push('output_truncated: true');
  parts.push(`stdout:\n${result.stdout || '(空)'}`);
  if (result.stderr.trim()) parts.push(`stderr:\n${result.stderr}`);
  return truncate(parts.join('\n'));
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function deny(reason: string): PolicyDecision {
  return { action: 'deny', risk: 'L0', reason };
}

export async function* runAgent(input: AgentRunInput): AsyncGenerator<AgentEvent> {
  const { machine, mode, provider, ssh } = input;
  const permission = input.permission ?? 'manual';
  const tools = buildTools(mode, permission);
  const systemPrompt = buildSystemPrompt({
    machine,
    mode,
    permission,
    account: input.account,
    provider,
    osPretty: machine.osPretty,
  });

  const messages: LlmMessage[] = [{ role: 'system', content: systemPrompt }];
  for (const item of input.history.slice(-40)) {
    const modeLabel =
      item.mode === 'rw'
        ? item.permission === 'full'
          ? '读写·完全权限'
          : '读写·手动模式'
        : item.mode === 'ro'
          ? '只读'
          : '';
    messages.push({
      role: item.role,
      content: modeLabel ? `【历史消息 · 当时模式：${modeLabel}】\n${item.content}` : item.content,
    });
  }
  const currentMode =
    mode === 'rw'
      ? permission === 'full'
        ? '读写（rw）· 完全权限'
        : '读写（rw）· 手动模式'
      : '只读（ro）';
  messages.push({
    role: 'system',
    content:
      `【本轮权限预检】当前模式：${currentMode}。请在做任何判断前先确认本结果，不要根据历史消息推断当前模式。` +
      (mode === 'rw' && permission === 'full'
        ? '所有操作都会直接执行，不会请求用户确认。除非用户明确要求“只给命令、不要执行”，否则应直接使用工具执行；不要要求用户确认，也不要要求用户切换到其他模式。灾难性操作和交互式命令仍会被后端拒绝。'
        : mode === 'rw'
          ? '读取类命令会自动执行；写操作和无法判断是否只读的操作会请求用户确认。除非用户明确要求“只给命令、不要执行”，否则应直接使用工具执行；不要要求用户自己执行，也不要要求用户切换到读写模式。'
        : '只允许诊断和读取；不要尝试写操作，也不要要求用户切换到其他模式。') +
      ' 历史消息中的模式标签只代表当时那一轮，不代表当前。',
  });
  messages.push({ role: 'user', content: input.userText });

  const deadline = Date.now() + RUN_TIMEOUT_MS;
  let step = 0;
  const lastToolOutputs = new Map<string, string>();
  let forceFinal = false;

  while (true) {
    if (input.signal.aborted) throw new Error('任务已取消');
    if (Date.now() >= deadline) throw new Error(RUN_TIMEOUT_MESSAGE);
    step += 1;
    yield { type: 'step', index: step };

    let result: StreamResult | undefined;
    for await (const event of streamChat({
      baseUrl: input.provider.baseUrl,
      apiKey: input.apiKey,
      model: input.provider.model,
      temperature: input.provider.temperature,
      messages,
      tools: forceFinal ? undefined : input.provider.supportsTools ? tools : undefined,
      signal: input.signal,
    })) {
      if (event.type === 'token') yield { type: 'token', text: event.text };
      else result = event.result;
    }
    if (!result) throw new Error('模型没有返回结果');
    if (forceFinal) {
      yield { type: 'final', content: result.content || '（模型没有返回最终结论）' };
      return;
    }
    if (!result.toolCalls.length) {
      yield { type: 'final', content: result.content || '（模型没有返回内容）' };
      return;
    }

    const toolCalls = result.toolCalls.map((call) => ({ ...call, id: call.id || crypto.randomUUID() }));
    messages.push({
      role: 'assistant',
      content: result.content || '',
      tool_calls: toolCalls.map((call) => ({
        id: call.id,
        type: 'function' as const,
        function: { name: call.name, arguments: call.arguments },
      })),
    });

    let madeNoProgress = false;
    for (const call of toolCalls) {
      if (input.signal.aborted) throw new Error('任务已取消');
      if (Date.now() >= deadline) throw new Error(RUN_TIMEOUT_MESSAGE);
      const callId = call.id;
      const tool = call.name;
      const args = parseArgs(call.arguments);

      let command = '';
      let decision: PolicyDecision;
      let deniedOutput = '';

      if (!TOOL_NAMES.has(tool)) {
        decision = deny(`未知工具：${tool}`);
        deniedOutput = `工具 ${tool} 不存在。可用工具：${tools.map((t) => t.function.name).join(', ')}`;
      } else if (tool === 'ssh_run') {
        command = typeof args.command === 'string' ? args.command : '';
        decision = command ? evaluate(command, mode) : deny('缺少 command 参数');
      } else if (tool === 'read_file') {
        command = typeof args.path === 'string' ? args.path : '';
        decision = command ? { action: 'allow', risk: 'L0', reason: '读取文件' } : deny('缺少 path 参数');
      } else {
        // write_file
        if (mode !== 'rw') {
          decision = deny('只读模式不允许写文件');
        } else {
          command = typeof args.path === 'string' ? args.path : '';
          decision = command ? { action: 'approve', risk: 'L2', reason: '写入文件需要确认' } : deny('缺少 path 参数');
        }
      }

      const displayCommand =
        tool === 'read_file' ? `read_file ${command}` : tool === 'write_file' ? `write_file ${command}` : command;

      const toolSignature =
        tool === 'write_file'
          ? `write_file|${command}|${typeof args.content === 'string' ? args.content : ''}`
          : `${tool}|${displayCommand}`;

      const autoApproved = permission === 'full' && decision.action === 'approve';
      yield {
        type: 'tool_call',
        id: callId,
        tool,
        command: displayCommand,
        risk: decision.risk,
        action: autoApproved ? 'allow' : decision.action,
      };

      let approved: boolean | null = null;
      let output = '';
      let exitCode: number | null = null;
      let durationMs = 0;

      if (decision.action === 'deny') {
        output = `策略拒绝：${decision.reason}\n${deniedOutput}`.trim();
        input.onAudit({
          runId: input.runId,
          tool,
          command: displayCommand,
          risk: decision.risk,
          approved: false,
          exitCode: null,
          outputPreview: output.slice(0, 500),
          output,
        });
        yield { type: 'tool_result', id: callId, tool, ok: false, exitCode: null, output, durationMs: 0 };
        messages.push({ role: 'tool', tool_call_id: callId, content: output });
        continue;
      }

      if (decision.action === 'approve' && !autoApproved) {
        const approval: ApprovalRequest = {
          id: crypto.randomUUID(),
          tool,
          command: displayCommand,
          risk: decision.risk,
          reason: decision.reason,
        };
        yield { type: 'approval_required', ...approval };
        approved = await input.requestApproval(approval);
        yield { type: 'approval_result', id: approval.id, approved };
        if (!approved) {
          output = '用户拒绝了该操作。不要重复尝试，向用户说明你原本打算做什么。';
          input.onAudit({
            runId: input.runId,
            tool,
            command: displayCommand,
            risk: decision.risk,
            approved: false,
            exitCode: null,
            outputPreview: output,
            output,
          });
          yield { type: 'tool_result', id: callId, tool, ok: false, exitCode: null, output, durationMs: 0 };
          messages.push({ role: 'tool', tool_call_id: callId, content: output });
          continue;
        }
      }

      const started = Date.now();
      try {
        if (tool === 'ssh_run') {
          const remainingMs = Math.max(1, deadline - Date.now());
          if (Date.now() >= deadline) throw new Error(RUN_TIMEOUT_MESSAGE);
          const execResult = await withDeadline(
            ssh.run(
              machine,
              mode,
              input.credential,
              input.secret,
              command,
              Math.min(60_000, remainingMs),
            ),
            deadline,
          );
          output = formatExec(execResult);
          exitCode = execResult.code;
          durationMs = execResult.durationMs;
        } else if (tool === 'read_file') {
          const content = await withDeadline(
            ssh.readFile(machine, mode, input.credential, input.secret, command, 20_000),
            deadline,
          );
          output = truncate(content);
          exitCode = 0;
          durationMs = Date.now() - started;
        } else {
          const content = typeof args.content === 'string' ? args.content : '';
          if (!content) throw new Error('content 为空');
          if (content.length > MAX_FILE_BYTES) throw new Error('文件内容超过 200KB 限制');
          const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
          const backup = `${command}.ai-bak-${stamp}`;
          const remainingMs = Math.max(1, deadline - Date.now());
          if (Date.now() >= deadline) throw new Error(RUN_TIMEOUT_MESSAGE);
          await ssh
            .run(
              machine,
              mode,
              input.credential,
              input.secret,
              `if [ -e ${shellQuote(command)} ]; then cp -a ${shellQuote(command)} ${shellQuote(backup)}; fi`,
              Math.min(30_000, remainingMs),
            )
            .catch(() => undefined);
          await withDeadline(
            ssh.writeFile(machine, mode, input.credential, input.secret, command, content),
            deadline,
          );
          output = `已写入 ${command}（如原文件存在，备份在 ${backup}）`;
          exitCode = 0;
          durationMs = Date.now() - started;
        }
      } catch (error) {
        output = `执行失败：${error instanceof Error ? error.message : String(error)}`;
        exitCode = -1;
        durationMs = Date.now() - started;
      }

      input.onAudit({
        runId: input.runId,
        tool,
        command: displayCommand,
        risk: decision.risk,
        approved: autoApproved ? true : approved,
        exitCode,
        durationMs,
        outputPreview: output.slice(0, 500),
        output,
      });
      yield {
        type: 'tool_result',
        id: callId,
        tool,
        ok: exitCode === 0,
        exitCode,
        output,
        durationMs,
      };
      messages.push({ role: 'tool', tool_call_id: callId, content: output });

      if (decision.action === 'allow' && tool !== 'write_file') {
        const normalized = normalizeToolOutput(output);
        const previous = lastToolOutputs.get(toolSignature);
        if (previous !== undefined && previous === normalized) madeNoProgress = true;
        lastToolOutputs.set(toolSignature, normalized);
      }
    }

    if (madeNoProgress) {
      messages.push({
        role: 'user',
        content:
          '上一条工具调用的结果与之前相同，没有获得新的信息。请停止轮询，不要再次调用工具，直接基于已有证据给出最终结论。',
      });
      forceFinal = true;
    }
  }
}

export type { AgentEvent, AuditRecord };
export type { Risk };
