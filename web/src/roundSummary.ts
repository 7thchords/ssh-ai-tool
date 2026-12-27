import type { Turn } from './types';

export type RoundStatus = Turn['status'] | 'disconnected';

const labels: Record<RoundStatus, string> = {
  done: '本轮已结束',
  cancelled: '本轮已停止',
  error: '本轮出错',
  disconnected: '连接中断',
  running: '本轮运行中',
};

export function roundSummary(status: RoundStatus, calls: { tool: string; status: string }[], missing?: string[]) {
  if (status !== 'done') return labels[status];
  const remote = calls.filter(call => call.tool !== 'lookup_history');
  if (!remote.length || remote.every(call => call.status === 'denied')) {
    return '本轮已结束 · 未执行远程命令';
  }
  if (missing?.length && remote.some(call => call.status === 'ok')) return '本轮已结束 · 部分项目未核实';
  return remote.some(call => call.status === 'ok')
    ? '本轮已结束 · 至少一条命令成功'
    : '本轮已结束 · 没有命令执行成功';
}

export function messageTime(date: Date, now: Date) {
  const clock = date.toTimeString().slice(0, 5);
  if (date.toDateString() === now.toDateString()) return clock;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString() && now.getTime() - date.getTime() < 86_400_000) {
    return '昨天 ' + clock;
  }
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return date.getFullYear() + '-' + month + '-' + day + ' ' + clock;
}
