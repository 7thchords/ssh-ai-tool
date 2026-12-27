export class ApiError extends Error {
  status: number;
  data: any;

  constructor(message: string, status: number, data: any) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const method = (init?.method || 'GET').toUpperCase();
  const requestInit: RequestInit = { ...init };
  if (method !== 'GET' && method !== 'HEAD' && requestInit.body === undefined) {
    requestInit.body = '{}';
  }
  const headers: Record<string, string> = { ...(requestInit.headers as Record<string, string> | undefined) };
  if (requestInit.body) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, { ...requestInit, headers });
  const text = await response.text();
  let data: any = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!response.ok) {
    const message = (data && typeof data === 'object' && data.error) || `HTTP ${response.status}`;
    throw new ApiError(String(message), response.status, data);
  }
  return data as T;
}

export type SseHandler = (event: string, data: any) => void;

export async function streamChatRequest(body: unknown, onEvent: SseHandler, signal: AbortSignal): Promise<void> {
  return streamRequest('/api/chat', body, onEvent, signal);
}

export async function streamRequest(url: string, body: unknown, onEvent: SseHandler, signal: AbortSignal): Promise<void> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok || !response.body) {
    const text = await response.text().catch(() => '');
    let message = `HTTP ${response.status}`;
    try {
      message = JSON.parse(text).error || message;
    } catch {
      if (text) message = text.slice(0, 300);
    }
    throw new Error(message);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let split = buffer.indexOf('\n\n');
    while (split >= 0) {
      const block = buffer.slice(0, split);
      buffer = buffer.slice(split + 2);
      let event = 'message';
      const dataLines: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      if (dataLines.length > 0) {
        try {
          onEvent(event, JSON.parse(dataLines.join('\n')));
        } catch {
          /* ignore malformed frame */
        }
      }
      split = buffer.indexOf('\n\n');
    }
  }
}
