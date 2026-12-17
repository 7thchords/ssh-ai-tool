import type { Provider, Turn } from '../types.js';
import { fetchWithProxy } from '../http.js';

function endpoint(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
}

function formatTurn(turn: Turn): string {
  const parts: string[] = [`【用户】${turn.userText}`];
  for (const event of turn.events) {
    if (event.type === 'tool') {
      parts.push(`【命令】${event.command}`);
      if (event.output) {
        parts.push(`【结果】\n${event.output.slice(0, 8000)}`);
      }
    } else if (event.type === 'assistant') {
      parts.push(`【回答】${event.content}`);
    }
  }
  return parts.join('\n\n');
}

export async function summarizeTurns(provider: Provider, apiKey: string, turns: Turn[]): Promise<string> {
  const transcript = turns.map(formatTurn).join('\n\n---\n\n').slice(0, 40_000);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const response = await fetchWithProxy(endpoint(provider.baseUrl), {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: provider.model,
      temperature: 0.2,
      max_tokens: 1200,
      stream: false,
      messages: [
        {
          role: 'system',
          content:
            '你是运维问题记录助手。阅读用户与 AI 的对话、执行过的命令和结果，写一段问题总结。' +
            '总结要包含现象、原因、解决方案；如果问题没有解决，就写清楚当前未解决。' +
            '长度可长可短，根据实际信息决定，不要编造不存在的信息。' +
            '只输出总结正文，不要标题、编号、Markdown 代码块或额外解释。',
        },
        { role: 'user', content: transcript },
      ],
    }),
    signal: AbortSignal.timeout(120_000),
  });

  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 500);
    throw new Error(`问题总结接口返回 ${response.status}：${detail || response.statusText}`);
  }

  const data = (await response.json()) as any;
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('问题总结接口没有返回内容');
  }
  return content.trim();
}
