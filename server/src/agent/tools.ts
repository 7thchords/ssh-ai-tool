import type { Mode, PermissionMode } from '../types.js';
import type { LlmToolDefinition } from './llm.js';

const SSH_RUN: LlmToolDefinition = {
  type: 'function',
  function: {
    name: 'ssh_run',
    description: '在目标服务器上执行一条 shell 命令，返回退出码、stdout 和 stderr。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的完整命令，例如 systemctl status nginx --no-pager -l' },
        purpose: { type: 'string', description: '一句话说明这条命令的目的，便于审计' },
      },
      required: ['command'],
    },
  },
};

const READ_FILE: LlmToolDefinition = {
  type: 'function',
  function: {
    name: 'read_file',
    description: '通过 SFTP 读取目标服务器上的文本文件，最多返回前 20000 字节。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '远程文件的绝对路径，例如 /etc/nginx/nginx.conf' },
      },
      required: ['path'],
    },
  },
};

const WRITE_FILE: LlmToolDefinition = {
  type: 'function',
  function: {
    name: 'write_file',
    description:
      '通过 SFTP 覆盖写入目标服务器上的文件。仅读写模式可用，每次写入都需要用户审批，写入前会尝试备份原文件。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '远程文件的绝对路径' },
        content: { type: 'string', description: '完整的新文件内容' },
        purpose: { type: 'string', description: '为什么要改这个文件，改了什么' },
      },
      required: ['path', 'content'],
    },
  },
};

export function buildTools(mode: Mode, permission: PermissionMode, machineIds: string[]): LlmToolDefinition[] {
  const sshRun: LlmToolDefinition = {
    ...SSH_RUN,
    function: {
      ...SSH_RUN.function,
      description:
        mode === 'rw'
          ? permission === 'full'
            ? '当前是读写模式·完全权限：可在目标服务器执行诊断和修改命令；所有操作直接执行，无需用户确认。'
            : '当前是读写模式·手动模式：读取类命令自动执行，修改命令会先请求用户确认。'
          : '当前只读，可直接调用查询命令，例如 df -h、free -m、kubectl get pods -A。每次提交一条命令，权限由平台校验。',
    },
  };
  const writeFile =
    permission === 'full'
      ? {
          ...WRITE_FILE,
          function: {
            ...WRITE_FILE.function,
            description:
              '通过 SFTP 覆盖写入目标服务器上的文件。当前是完全权限模式，写入会直接执行，无需用户审批，写入前会尝试备份原文件。',
          },
        }
      : WRITE_FILE;
  const tools = mode === 'rw' ? [sshRun, READ_FILE, writeFile] : [sshRun, READ_FILE];
  return tools.map((tool) => {
    const parameters = tool.function.parameters;
    const machineId = { type: 'string', enum: machineIds, description: '从当前对话的机器清单复制准确的 machineId' };
    return {
      ...tool,
      function: {
        ...tool.function,
        parameters: {
          ...parameters,
          properties: { machineId, ...(parameters.properties as object) },
          required: [...(parameters.required as string[]), 'machineId'],
        },
      },
    };
  });
}

export const TOOL_NAMES = new Set(['ssh_run', 'read_file', 'write_file']);
