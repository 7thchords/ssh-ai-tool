// Per turn and per machine. Linux guest counters are already included in user/nice.
export function cpuSampler() {
  const samples = new Map<string, number[]>();
  return (machineId: string, stdout: string): string => {
    const fields = stdout.trim().split(/\s+/);
    if (fields[0] !== 'cpu' || fields.length < 5) return '';
    const current = fields.slice(1, 9).map(Number);
    if (!current.every(n => Number.isSafeInteger(n) && n >= 0)) return '';
    const previous = samples.get(machineId);
    samples.set(machineId, current);
    if (!previous) return 'CPU 使用率待第二次采样';
    if (previous.length !== current.length) return 'CPU 采样字段变化，使用率未知';
    const delta = current.map((value, i) => value - previous[i]);
    const total = delta.reduce((sum, value) => sum + value, 0);
    if (total <= 0 || delta.some(value => value < 0)) return 'CPU 采样差值无效，使用率未知';
    const idle = delta[3] + (delta[4] ?? 0);
    return 'CPU 使用率（两次采样，空闲含 iowait）：' + ((total - idle) * 100 / total).toFixed(1) + '%';
  };
}

export function memoryUsage(stdout: string): string {
  // Use the "used" column reported by free. "free" can exclude reclaimable cache.
  const row = stdout.split(/\r?\n/).find(line => /^Mem:\s/.test(line));
  if (!row) return '';
  const [, total, used] = row.trim().split(/\s+/).map(Number);
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(used) || total <= 0 || used < 0 || used > total) return '';
  return '内存使用率（已用/总量）：' + (100 * used / total).toFixed(1) + '%';
}
