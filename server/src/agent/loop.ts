import crypto from 'node:crypto';
import type { AgentEvent, AgentRunInput, ApprovalRequest, AuditRecord } from './types.js';
import type { LlmMessage, StreamResult } from './llm.js';
import { streamChat } from './llm.js';
import { buildSystemPrompt } from './prompt.js';
import { HISTORY_TOOL } from './memory.js';
import { buildTools, TOOL_NAMES } from './tools.js';
import { evaluate, type PolicyDecision, type Risk } from '../ssh/policy.js';
import { SSH_OPERATION_TIMEOUT_MS } from '../ssh/manager.js';

const MAX_FILE_BYTES = 200_000;

function truncate(text: string, max = 12_000): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max - 3200);
  const tail = text.slice(-3000);
  return `${head}\n\n... [输出过长，已截断 ${text.length - max} 字符] ...\n\n${tail}`;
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
  if (result.timedOut) parts.push('timeout: true（本条命令超时，SSH 通道已关闭；后台进程状态需核实，请继续分析）');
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
  const { targets, mode, provider, ssh } = input;
  const permission = input.permission ?? 'manual';
  const tools = [...buildTools(mode, permission, targets.map((target) => target.machine.id)), HISTORY_TOOL];
  const systemPrompt = buildSystemPrompt({ targets, mode, permission, provider });

  const messages: LlmMessage[] = [{ role: 'system', content: systemPrompt }, ...input.history];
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

  let step = 0;
  const lastToolOutputs = new Map<string, string>();
  let forceFinal = false;

  while (true) {
    if (input.signal.aborted) throw new Error('任务已取消');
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
      yield { type: 'final', content: result.content || '已停止工具调用，模型没有返回进一步结论。可根据已获得的结果继续提问。' };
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
      // Model-generated call ids can repeat across rounds. UI and approvals use a unique local id.
      const callId = crypto.randomUUID();
      const tool = call.name;
      const args = parseArgs(call.arguments);
      if (madeNoProgress) {
        messages.push({ role: 'tool', tool_call_id: call.id, content: '检测到重复执行，已停止后续工具调用。此操作未执行。' });
        continue;
      }
      const observeResult = (signature: string, normalized: string) => {
        if (lastToolOutputs.get(signature) === normalized) madeNoProgress = true;
        lastToolOutputs.set(signature, normalized);
      };

      if (tool === HISTORY_TOOL.function.name) {
        const command = typeof args.id === 'string' ? args.id : typeof args.query === 'string' ? args.query : '全部历史';
        yield { type: 'tool_call', id: callId, tool, command, risk: 'L0', action: 'allow' };
        const output = input.lookupHistory(args);
        input.onAudit({
          runId: input.runId, tool, command, risk: 'L0', approved: null,
          exitCode: 0, durationMs: 0, outputPreview: output.slice(0, 500), output,
        });
        yield { type: 'tool_result', id: callId, tool, ok: true, exitCode: 0, output, durationMs: 0 };
        messages.push({ role: 'tool', tool_call_id: call.id, content: output });
        // Avoid looping on an identical local lookup.
        const signature = JSON.stringify([tool, args]);
        observeResult(signature, output);
        continue;
      }
      const selected = args.machineId === undefined && targets.length === 1 && !input.requireMachineId
        ? targets[0]
        : targets.find((item) => item.machine.id === args.machineId);
      const target = selected?.info;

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

      if (!selected) {
        decision = deny('缺少有效的 machineId 或目标不在本轮清单内。未执行，请核实目标。');
      }

      const displayCommand =
        tool === 'read_file' ? `read_file ${command}` : tool === 'write_file' ? `write_file ${command}` : command;

      const toolSignature = JSON.stringify([target?.machineId ?? args.machineId, tool, displayCommand, args.content]);
      const resultForModel = (output: string, written = false) => {
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ target, output }) });
        // A policy decision describes authorization, not whether an operation makes progress.
        // Successful identical file writes may produce distinct backup timestamps.
        observeResult(toolSignature, written ? '写入成功' : normalizeToolOutput(output));
      };

      const autoApproved = permission === 'full' && decision.action === 'approve';
      yield {
        type: 'tool_call',
        target,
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

      if (!selected || decision.action === 'deny') {
        output = `策略拒绝：${decision.reason}\n${deniedOutput}`.trim();
        input.onAudit({
          target,
          runId: input.runId,
          tool,
          command: displayCommand,
          risk: decision.risk,
          approved: false,
          exitCode: null,
          outputPreview: output.slice(0, 500),
          output,
        });
        if (!selected) forceFinal = true;
        yield { type: 'tool_result', target, id: callId, tool, ok: false, exitCode: null, output, durationMs: 0 };
        resultForModel(output);
        continue;
      }

      if (decision.action === 'approve' && !autoApproved) {
        const approval: ApprovalRequest = {
          id: crypto.randomUUID(),
          callId,
          target: selected.info,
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
            target,
            runId: input.runId,
            tool,
            command: displayCommand,
            risk: decision.risk,
            approved: false,
            exitCode: null,
            outputPreview: output,
            output,
          });
          yield { type: 'tool_result', target, id: callId, tool, ok: false, exitCode: null, output, durationMs: 0 };
          resultForModel(output);
          continue;
        }
      }

      const started = Date.now();
      try {
        if (input.signal.aborted) throw new Error('任务已取消');
        const { machine } = selected;
        const { credential, secret } = selected.resolve();
        if (tool === 'ssh_run') {
          const execResult = await ssh.run(machine, mode, credential, secret, command, SSH_OPERATION_TIMEOUT_MS, input.signal);
          output = formatExec(execResult);
          exitCode = execResult.timedOut ? null : execResult.code;
          durationMs = execResult.durationMs;
        } else if (tool === 'read_file') {
          const content = await ssh.readFile(machine, mode, credential, secret, command, 20_000, input.signal);
          output = truncate(content);
          exitCode = 0;
          durationMs = Date.now() - started;
        } else {
          const content = typeof args.content === 'string' ? args.content : '';
          if (!content) throw new Error('content 为空');
          if (content.length > MAX_FILE_BYTES) throw new Error('文件内容超过 200KB 限制');
          const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
          const backup = `${command}.ai-bak-${stamp}`;
          const backupResult = await ssh.run(
            machine, mode, credential, secret,
            `if [ -e ${shellQuote(command)} ]; then cp -a ${shellQuote(command)} ${shellQuote(backup)}; fi`,
            SSH_OPERATION_TIMEOUT_MS, input.signal,
          ).catch((error) => {
            if (input.signal.aborted) throw error;
            return undefined;
          });
          if (backupResult?.timedOut) throw new Error('备份命令超时，未继续写入文件');
          if (input.signal.aborted) throw new Error('任务已停止');
          selected.resolve();
          await ssh.writeFile(machine, mode, credential, secret, command, content, input.signal);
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
        target,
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
        type: 'tool_result', target,
        id: callId,
        tool,
        ok: exitCode === 0,
        exitCode,
        output,
        durationMs,
      };
      resultForModel(output, tool === 'write_file' && exitCode === 0);
      if (input.signal.aborted) throw new Error('任务已取消');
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
