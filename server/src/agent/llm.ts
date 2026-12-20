import { fetchWithProxy } from '../http.js';

export interface LlmToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface LlmToolCallPayload {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: LlmToolCallPayload[];
  tool_call_id?: string;
  name?: string;
}

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface StreamResult {
  content: string;
  toolCalls: LlmToolCall[];
  usage?: unknown;
}

export type ChatStreamEvent =
  | { type: 'token'; text: string }
  | { type: 'result'; result: StreamResult };

export interface StreamChatOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens?: number;
  messages: LlmMessage[];
  tools?: LlmToolDefinition[];
  signal: AbortSignal;
}

function endpoint(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
}

async function post(opts: StreamChatOptions, streamUsage: boolean): Promise<Response> {
  const body: Record<string, unknown> = {
    model: opts.model,
    messages: opts.messages,
    temperature: opts.temperature,
    stream: true,
  };
  if (opts.maxTokens !== undefined) body.max_tokens = opts.maxTokens;
  if (streamUsage) body.stream_options = { include_usage: true };
  if (opts.tools && opts.tools.length > 0) {
    body.tools = opts.tools;
    body.tool_choice = 'auto';
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (opts.apiKey.trim()) headers.Authorization = `Bearer ${opts.apiKey.trim()}`;
  return fetchWithProxy(endpoint(opts.baseUrl), {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.any([opts.signal, AbortSignal.timeout(180_000)]),
  });
}

export async function* streamChat(opts: StreamChatOptions): AsyncGenerator<ChatStreamEvent> {
  let response = await post(opts, true);
  if (!response.ok && response.status === 400) {
    // Some OpenAI-compatible endpoints reject stream_options; retry once without it.
    response = await post(opts, false);
  }
  if (!response.ok || !response.body) {
    const detail = (await response.text().catch(() => '')).slice(0, 800);
    throw new Error(`模型接口返回 ${response.status}：${detail || response.statusText}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let fullContent = '';
  let pending = '';
  let usage: unknown;
  const calls: LlmToolCall[] = [];

  const handleEvent = (raw: string): void => {
    const dataLines = raw
      .split('\n')
      .map((line) => line.replace(/\r$/, ''))
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim());
    for (const data of dataLines) {
      if (!data || data === '[DONE]') continue;
      let json: any;
      try {
        json = JSON.parse(data);
      } catch {
        continue;
      }
      if (json.usage) usage = json.usage;
      const delta = json.choices?.[0]?.delta ?? json.choices?.[0]?.message;
      if (!delta) continue;
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        fullContent += delta.content;
        pending += delta.content;
      }
      const toolDeltas = delta.tool_calls;
      if (Array.isArray(toolDeltas)) {
        for (const tc of toolDeltas) {
          const index = typeof tc.index === 'number' ? tc.index : 0;
          const slot = (calls[index] ??= { id: '', name: '', arguments: '' });
          if (tc.id) slot.id = tc.id;
          if (tc.function?.name) slot.name = tc.function.name;
          if (tc.function?.arguments) slot.arguments += tc.function.arguments;
        }
      }
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let split = buffer.indexOf('\n\n');
    while (split >= 0) {
      const event = buffer.slice(0, split);
      buffer = buffer.slice(split + 2);
      handleEvent(event);
      if (pending) {
        yield { type: 'token', text: pending };
        pending = '';
      }
      split = buffer.indexOf('\n\n');
    }
  }
  if (buffer.trim()) handleEvent(buffer);

  yield {
    type: 'result',
    result: {
      content: fullContent,
      toolCalls: calls.filter((call) => call.name),
      usage,
    },
  };
}
