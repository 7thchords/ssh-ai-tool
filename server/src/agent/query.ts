import type { AgentRunInput } from './types.js';

type Check = 'cpu' | 'memory' | 'disk' | 'services' | 'pods' | 'endpoints';

const checks: Record<Check, [label: string, hint: string]> = {
  cpu: ['CPU 使用率', 'head -n 1 /proc/stat'],
  memory: ['内存', 'free -m'],
  disk: ['文件系统', 'df -h'],
  services: ['K8s Service', 'kubectl get svc -A'],
  pods: ['Pod 状态', 'kubectl get pods -A'],
  endpoints: ['服务后端', 'kubectl get endpoints -A'],
};

// A reminder is only appropriate for an explicit live query with unambiguous scope.
// The hints below never enter the SSH executor. All calls still go through the normal policy.
export function planQuery(input: Pick<AgentRunInput, 'userText' | 'mode' | 'targets' | 'requireMachineId'>) {
  const { userText, mode, targets } = input;
  if (mode !== 'ro' || !targets.length) return;
  const text = userText.toLowerCase().replace(/\s+/g, '');
  // Do not turn an explanation, quoted text or a change request into an extra SSH attempt.
  const askingForAdvice = /如何|怎么|为什么|解释|示例|教程|脚本|步骤|方案|给我命令|提供命令|什么命令|命令是|是否可以|能否|只[给需想说要写返列分析]|仅[给供看说返分展]|模拟|假设|如果|历史|之前|上次|刚才|昨天|根据|引用|[“”\x60]|explain|howto|dryrun/;
  const noExecution = /请勿|禁止|不[要用需必许查连能去执运操访发]|别[查执动连跑运操]|先不|暂不|无需|勿查|勿执行|先问|donot|don't|without/;
  const changeOrExclusion = /重启|关闭|删除|修改|部署|升级|清理|切换|安装|重置|执行以下|写入|调整|更改|扩容|卸载|停止|跳过|除了|排除|计划|稍后|明天|下次/;
  if (askingForAdvice.test(text) || noExecution.test(text) || changeOrExclusion.test(text)) return;
  const k8s = /k(?:8|八)s|kubernetes/.test(text);
  if (k8s && /指定|命名空间|namespace|单个|某个|仅查|只查|只看|仅看|特定|部分|deployment|ingress|\b-n[a-z]/.test(text)) return;
  const inspect = /查询|检查|查看|查下|查一|查查|帮我查|检测|排查|看下|看一|看看|巡检|监测|获取|列出|实时|当前|现在|正常[吗么]|健康[吗么]|有问题[吗么]|异常[吗么]/.test(text);
  if (!inspect) return;

  const needed: Check[] = [];
  if (k8s && /各个服务|所有服务|全部服务|各服务|服务都|服务是否|服务健康|全部的服务/.test(text)) needed.push('services', 'pods', 'endpoints');
  else if (k8s && /集群状态|集群的状态|集群健康|全部pod|所有pod/.test(text)) needed.push('pods');
  if (!k8s && /cpu|处理器/.test(text) && !/核数|型号|温度|配置/.test(text)) needed.push('cpu');
  if (!k8s && /内存|ram使用/.test(text)) needed.push('memory');
  if (!k8s && /文件系统使用|磁盘使用|磁盘空间|磁盘占用|磁盘容量/.test(text)) needed.push('disk');

  if (!needed.length) return;

  // A cluster can be queried via one control-plane node. Never fan it out to
  // all hosts merely because they appear in the conversation.
  const all = /所有机器|每台机器|各台机器|全部机器|所选机器|选中的机器|所有服务器|每台服务器/.test(text);
  const count = text.match(/([一二两三四五六七八九十\d]+)台/);
  const digits = count?.[1].replace('两', '二');
  const number = digits ? Number(digits) || '零一二三四五六七八九十'.indexOf(digits) : undefined;
  const named = targets.filter(({ info }) => [info.name, info.host].some(value => {
    if (!value) return false;
    const name = value.toLowerCase();
    const at = text.indexOf(name);
    return at >= 0 && !/[a-z0-9_.-]/.test(text[at + name.length] ?? '') && !/[a-z0-9_.-]/.test(text[at - 1] ?? '');
  }));
  if (count && (!number || number < 1 || number !== (named.length || targets.length))) return;
  let scope = named;
  if (!scope.length && targets.length === 1 && !input.requireMachineId && !/\d+\.\d+\.\d+\.\d+/.test(text)) scope = targets;
  if (!scope.length && !k8s && (all || number === targets.length)) scope = targets;
  if (!scope.length) return;

  const sampled = new Set<string>();
  const missing = new Map(scope.map(t => [t.machine.id, new Set(needed)]));
  const gaps = () => scope.flatMap(t => {
    const items = [...missing.get(t.machine.id)!];
    return items.length ? [{ target: t.info, items }] : [];
  });
  return {
    incomplete: () => [...missing.values()].some(items => items.size > 0),
    hint: () => gaps().flatMap(({ target, items }) => items.map(key => {
      const sample = key !== 'cpu' ? '' : sampled.has(target.machineId) ? '（补第二次采样）' : '（第一次采样）';
      return 'machineId=' + target.machineId + ' command=' + checks[key][1] + sample;
    })).join('\n'),
    allowsRetry(id: string, command: string) {
      const pending = missing.get(id);
      if (!pending?.size) return false;
      return [...pending].some(key => command.trim() === checks[key][1]);
    },
    note: () => gaps().map(({ target, items }) =>
      target.name + '：' + items.map(key => checks[key][0]).join('、')),
    observe(id: string, command: string, stdout: string, measurement: string) {
      const pending = missing.get(id);
      if (!pending || !stdout.trim()) return;
      if (command === checks.cpu[1] && measurement) {
        sampled.add(id);
        if (measurement.endsWith('%')) pending.delete('cpu');
      }
      if (/^free\b/.test(command) && /^Mem:\s+\d+\s+\d+/m.test(stdout)) pending.delete('memory');
      if (/^df\b/.test(command) && /\d+%/.test(stdout)) pending.delete('disk');
      // A selector, a single named object, or a shortened pipeline cannot prove cluster-wide coverage.
      const resource = command.match(/^kubectl\s+get\s+([a-z]+)\s+(?:-A|--all-namespaces)(?:\s+-o\s+wide)?$/)?.[1];
      if (!resource || !/^NAMESPACE\s+NAME\b/im.test(stdout)) return;
      if (['svc', 'service', 'services'].includes(resource)) pending.delete('services');
      if (['pods', 'pod', 'po'].includes(resource)) pending.delete('pods');
      if (['endpoints', 'endpoint', 'ep', 'endpointslice', 'endpointslices'].includes(resource)) pending.delete('endpoints');
    },
  };
}
