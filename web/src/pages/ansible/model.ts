import { api } from '../../api';

export interface Book {
  id: string;
  revision: string;
  name: string;
  entry: string;
  updated: string;
}
export type Project = Pick<Book, 'name' | 'entry'> &
  Partial<Book> & { files: Record<string, string>; draftId?: string };
export type Mode = 'run' | 'check' | 'syntax';
export const modes = { run: '正式执行', check: '检查模式', syntax: '语法检查' };
export const states = {
  preparing: '准备中',
  running: '运行中',
  failed: '失败',
  partial: '部分失败',
  skipped: '全部跳过',
  success: '成功',
};
export interface Job {
  id: string;
  started: number;
  ended?: number;
  mode: Mode;
  state: keyof typeof states;
  targets: { id: string; alias: string; name: string; host: string; port: number }[];
  book: Book;
  error?: string;
  failed?: number;
  onDemand?: boolean;
}
export interface Detail extends Job {
  log: string;
  expired?: boolean;
  truncated: boolean;
  code?: number;
  progress: Record<
    string,
    {
      status: string;
      task?: string;
      location?: string;
      summary?: Record<string, number>;
      failure?: Record<string, string>;
    }
  >;
  artifacts: { name: string; size: number; pending?: boolean }[];
  cleared?: boolean;
}
export interface Overview {
  controller: { name: string; host: string; username: string };
  books: Book[];
  jobs: Job[];
}

export const endpoint = '/api/ansible';
export function request<T>(url: string, body?: unknown): Promise<T> {
  return api<T>(endpoint + url, body ? { method: 'POST', body: JSON.stringify(body) } : undefined);
}
export function duration(job: Job) {
  const seconds = Math.max(0, Math.floor(((job.ended ?? Date.now()) - job.started) / 1000));
  return (seconds >= 60 ? Math.floor(seconds / 60) + ' 分 ' : '') + (seconds % 60) + ' 秒';
}
export function encode(bytes: Uint8Array) {
  let raw = '';
  for (let i = 0; i < bytes.length; i += 16384) raw += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return btoa(raw);
}
export function decode(data: string) {
  return Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
}
export function contents(data: string) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(decode(data));
    return text.includes('\0') ? null : text;
  } catch {
    return null;
  }
}
