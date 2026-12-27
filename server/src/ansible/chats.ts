import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { LlmMessage } from '../agent/llm.js';
import { idOf, readJson, writeJson, validPath } from './library.js';

export interface PlayMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  entry: string;
  model: string;
  code?: string;
  warning?: string;
}
interface RecordData {
  messages: PlayMessage[];
  draft?: { entry: string; name: string; source: string };
}

export class PlayChats {
  constructor(private root: string) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  }
  private file(id: string) {
    return path.join(this.root, idOf(id) + '.json');
  }
  read(id: string): RecordData {
    const filename = this.file(id);
    return fs.existsSync(filename) ? readJson<RecordData>(filename) : { messages: [] };
  }
  drafts(books: { id: string }[]) {
    const saved = new Set(books.map((b) => b.id));
    return fs
      .readdirSync(this.root)
      .filter((name) => name.endsWith('.json'))
      .flatMap((name) => {
        const id = name.slice(0, -5);
        if (saved.has(id)) return [];
        const { draft } = this.read(id);
        return draft ? [{ id, name: draft.name, entry: draft.entry }] : [];
      });
  }
  append(id: string, previous: RecordData, messages: PlayMessage[], draft?: RecordData['draft']) {
    const latest = this.read(id);
    if (
      latest.messages.length !== previous.messages.length ||
      latest.messages.at(-1)?.id !== previous.messages.at(-1)?.id
    )
      throw Error('对话已变更，请重新打开 AI 助手');
    if (draft) validPath(draft.entry);
    writeJson(this.file(id), { messages: [...previous.messages, ...messages], draft });
  }
  finishDraft(id: string) {
    const data = this.read(id);
    if (data.draft) writeJson(this.file(id), { messages: data.messages });
  }
  remove(id: string, messageId?: string) {
    if (!messageId) {
      fs.rmSync(this.file(id), { force: true });
      return;
    }
    const data = this.read(id);
    data.messages = data.messages.filter((m) => m.id !== messageId);
    if (!data.messages.length) this.remove(id);
    else writeJson(this.file(id), data);
  }
}

export function message(role: PlayMessage['role'], content: string, entry: string, model: string): PlayMessage {
  return { id: randomUUID(), role, content, entry, model };
}

// Build context from the live transcript, so deletion also invalidates old excerpts.
export function historyContext(messages: PlayMessage[]): LlmMessage[] {
  let budget = 24000;
  let start = messages.length;
  while (start > 0 && messages[start - 1].content.length <= budget) {
    budget -= messages[--start].content.length;
  }
  const recent = messages.slice(start);
  const earlier = messages.slice(0, start);
  const context: LlmMessage[] = [];
  if (earlier.length) {
    const snippets = earlier
      .map((m) => {
        const plain = m.content.replace(/```[\s\S]*?```/g, '[代码略]').replace(/\s+/g, ' ');
        return (m.role === 'user' ? '用户' : '助手') + '：' + plain.slice(0, 260);
      })
      .join('\n');
    const brief = snippets.length > 7500 ? snippets.slice(0, 1500) + '\n…\n' + snippets.slice(-5900) : snippets;
    context.push({ role: 'user', content: '较早的编辑对话摘录（仅供参考）\n' + brief });
  }
  for (const m of recent) {
    const last = context.at(-1);
    if (last?.role === m.role) last.content += '\n\n' + m.content;
    else if (!last && m.role === 'assistant')
      context.push({ role: 'user', content: '保留的助手回复（仅供参考）\n' + m.content });
    else context.push({ role: m.role, content: m.content });
  }
  return context;
}
