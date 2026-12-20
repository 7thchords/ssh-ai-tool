import type { Mode } from '../types.js';
import { commandName, isReadOnlyCommand, isSimpleReadCommand } from './read-command.js';

export type Risk = 'L0' | 'L1' | 'L2' | 'L3';

export interface PolicyDecision {
  action: 'allow' | 'approve' | 'deny';
  risk: Risk;
  reason: string;
}

/**
 * Commands that are safe to run on a read-only account. Anything not in this
 * list is rejected before it ever reaches SSH.
 */
const READ_ONLY_HEADS = new Set([
  'ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'zgrep', 'zcat', 'bzcat',
  'df', 'du', 'free', 'uptime', 'uname', 'hostname', 'whoami', 'id', 'groups',
  'date', 'cal', 'ps', 'pgrep', 'ss', 'netstat', 'ip', 'ifconfig', 'route', 'arp',
  'ping', 'traceroute', 'dig', 'nslookup',
  'systemctl', 'journalctl', 'dmesg', 'getenforce', 'sestatus', 'ausearch',
  'docker', 'podman', 'kubectl', 'crictl',
  'lsblk', 'blkid', 'findmnt', 'mount', 'lsof', 'fuser', 'stat', 'file', 'wc',
  'sort', 'uniq', 'cut', 'tr', 'find', 'readlink', 'realpath', 'dirname', 'basename',
  'which', 'whereis', 'type', 'rpm', 'dpkg', 'apt', 'yum', 'dnf',
  'systemd-analyze', 'hostnamectl', 'timedatectl', 'localectl',
  'vmstat', 'iostat', 'mpstat', 'sar', 'pidstat', 'nproc', 'lscpu', 'lsmem',
  'lsusb', 'lspci', 'nginx', 'httpd', 'apachectl', 'crontab',
]);

const FOLLOW_FLAGS = new Set(['-f', '-F', '--follow', '--follow=name']);

const CATASTROPHIC: Array<[RegExp, string]> = [
  [/\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(\/|\/\*|~|\$HOME)(\s|$)/, '递归删除根目录或家目录'],
  [/\bmkfs(\.\w+)?\s/, '格式化文件系统'],
  [/\bdd\b[^\n]*\bof=\/dev\//, '直接写块设备'],
  [/\b(shutdown|reboot|poweroff|halt)\b/, '关机或重启'],
  [/\binit\s+[06]\b/, '切换运行级别'],
  [/>\s*\/dev\/(sd|nvme|vd|hd|mmcblk)/, '写裸设备'],
  [/\bchmod\s+-R\s+777\s+\//, '根目录权限全开'],
  [/:\s*\(\s*\)\s*\{.*\};?\s*:/, 'fork bomb'],
  [/\buserdel\s+-r\s+root\b/, '删除 root 用户'],
];

interface ScanResult {
  segments: string[];
  badMeta?: string;
}

/** Split a command respecting quotes, reject unquoted shell metacharacters. */
function scanCommand(command: string): ScanResult {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '|') {
      if (command[i + 1] === '|') return { segments: [], badMeta: '||' };
      segments.push(current);
      current = '';
      continue;
    }
    if (ch === ';' || ch === '&' || ch === '<' || ch === '>' || ch === '`' || ch === '\n' || ch === '\r') {
      return { segments: [], badMeta: ch };
    }
    if (ch === '$' && (command[i + 1] === '(' || command[i + 1] === '{')) {
      return { segments: [], badMeta: '$(' };
    }
    if (ch === '$') return { segments: [], badMeta: '$' };
    current += ch;
  }
  if (quote) return { segments: [], badMeta: '引号未闭合' };
  segments.push(current);
  return { segments };
}

function tokenize(segment: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let started = false;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started || current) {
        out.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += ch;
    started = true;
  }
  if (started || current) out.push(current);
  return out;
}

function hasAny(tokens: string[], needles: string[]): boolean {
  return tokens.some((t) => needles.includes(t));
}

function sub(tokens: string[], index = 1): string | undefined {
  return tokens[index];
}

function findSubcommand(tokens: string[], valueFlags: Set<string>): string | undefined {
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.startsWith('-')) {
      if (!token.includes('=') && valueFlags.has(token)) i += 1;
      continue;
    }
    return token;
  }
  return undefined;
}

/**
 * Validate a single segment against read-only semantics.
 * Returns null when allowed, or a human readable denial reason.
 */
function validateReadOnlySegment(tokens: string[], heads: Set<string> = READ_ONLY_HEADS): string | null {
  if (tokens.length === 0) return '空命令';
  const head = tokens[0];
  if (tokens.length > 400) return '命令过长';
  if (!heads.has(head)) return `只读模式不允许命令：${head}`;

  if (hasAny(tokens, ['sudo', 'su'])) return '只读模式不允许提权';

  switch (head) {
    case 'systemctl': {
      const allowed = new Set([
        'status', 'is-active', 'is-enabled', 'is-failed', 'list-units', 'list-unit-files',
        'list-timers', 'list-sockets', 'list-dependencies', 'cat', 'show', 'get-default',
        'is-system-running', 'help',
      ]);
      if (!allowed.has(sub(tokens) ?? '')) return 'systemctl 只允许查询类子命令';
      return null;
    }
    case 'journalctl': {
      if (hasAny(tokens, ['--vacuum-size', '--vacuum-time', '--vacuum-files', '--rotate', '--flush', '--sync', '--setup-keys'])) {
        return 'journalctl 该参数会修改日志';
      }
      if (hasAny(tokens, [...FOLLOW_FLAGS])) return 'journalctl 不允许跟随模式';
      return null;
    }
    case 'docker':
    case 'podman': {
      const allowed = new Set(['ps', 'logs', 'images', 'inspect', 'stats', 'version', 'info', 'port', 'top', 'diff']);
      if (!allowed.has(sub(tokens) ?? '')) return `${head} 只允许查询类子命令`;
      if (hasAny(tokens, [...FOLLOW_FLAGS])) return `${head} 不允许跟随模式`;
      return null;
    }
    case 'kubectl': {
      const allowed = new Set(['get', 'describe', 'logs', 'top', 'explain', 'api-resources', 'version']);
      const command = findSubcommand(
        tokens,
        new Set([
          '--kubeconfig',
          '--context',
          '--namespace',
          '-n',
          '--server',
          '-s',
          '--token',
          '--as',
          '--as-group',
          '--request-timeout',
          '--certificate-authority',
          '--client-certificate',
          '--client-key',
          '-v',
          '--v',
        ]),
      );
      if (!allowed.has(command ?? '')) return 'kubectl 只允许查询类子命令';
      if (hasAny(tokens, [...FOLLOW_FLAGS])) return 'kubectl 不允许跟随模式';
      return null;
    }
    case 'crictl': {
      const allowed = new Set(['ps', 'logs', 'images', 'inspect', 'info', 'version']);
      if (!allowed.has(sub(tokens) ?? '')) return 'crictl 只允许查询类子命令';
      if (hasAny(tokens, [...FOLLOW_FLAGS])) return 'crictl 不允许跟随模式';
      return null;
    }
    case 'ip': {
      const objects = new Set(['addr', 'a', 'route', 'r', 'link', 'l', 'neigh', 'n', 'rule', 'tunnel']);
      if (!objects.has(sub(tokens) ?? '')) return 'ip 只允许查询网络信息';
      const verbs = tokens.slice(2);
      const mutating = new Set(['add', 'del', 'delete', 'set', 'flush', 'replace', 'change', 'append']);
      if (verbs.some((v) => mutating.has(v))) return 'ip 不允许修改网络配置';
      return null;
    }
    case 'find': {
      if (hasAny(tokens, ['-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls'])) {
        return 'find 不允许执行或写入类动作';
      }
      return null;
    }
    case 'tail': {
      if (hasAny(tokens, [...FOLLOW_FLAGS])) return 'tail 不允许跟随模式';
      return null;
    }
    case 'top': {
      if (!tokens.includes('-b')) return 'top 必须使用批处理模式（-b）';
      return null;
    }
    case 'ping': {
      if (!tokens.includes('-c')) return 'ping 必须指定次数（-c）';
      return null;
    }
    case 'apt': {
      const allowed = new Set(['list', 'search', 'show', 'policy']);
      if (!allowed.has(sub(tokens) ?? '')) return 'apt 只允许查询类子命令';
      return null;
    }
    case 'yum':
    case 'dnf': {
      const allowed = new Set(['list', 'info', 'search', 'repolist', 'check-update']);
      if (!allowed.has(sub(tokens) ?? '')) return `${head} 只允许查询类子命令`;
      return null;
    }
    case 'rpm': {
      const arg = sub(tokens) ?? '';
      if (!(arg.startsWith('-q') || arg === '--query')) return 'rpm 只允许查询';
      return null;
    }
    case 'dpkg': {
      const arg = sub(tokens) ?? '';
      if (!['-l', '-L', '-s', '--list', '--status'].includes(arg)) return 'dpkg 只允许查询';
      return null;
    }
    case 'mount': {
      if (tokens.length === 1 || sub(tokens) === '-l') return null;
      return 'mount 只允许列出挂载点';
    }
    case 'crontab': {
      if (sub(tokens) === '-l' && tokens.length === 2) return null;
      return 'crontab 只允许 -l 查询';
    }
    case 'nginx': {
      if (hasAny(tokens, ['-t', '-T', '-v', '-V'])) return null;
      return 'nginx 只允许配置检查';
    }
    case 'httpd':
    case 'apachectl': {
      if (hasAny(tokens, ['-t', '-S', '-v', '-V'])) return null;
      return `${head} 只允许配置检查`;
    }
    case 'hostnamectl':
    case 'timedatectl':
    case 'localectl': {
      if (tokens.length === 1 || sub(tokens) === 'status') return null;
      return `${head} 只允许查询状态`;
    }
    case 'hostname': {
      if (tokens.length === 1 || hasAny(tokens, ['-f', '--fqdn', '-i', '-I', '-s', '--short'])) return null;
      return 'hostname 只允许查询';
    }
    case 'date': {
      if (hasAny(tokens, ['-s', '--set'])) return 'date 不允许设置时间';
      return null;
    }
    case 'sort': {
      if (hasAny(tokens, ['-o', '--output'])) return 'sort 不允许写文件';
      return null;
    }
    case 'curl': {
      for (let i = 1; i < tokens.length; i += 1) {
        const token = tokens[i];
        const next = tokens[i + 1];
        if (['-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '-F', '--form', '-T', '--upload-file', '-O', '--remote-name'].includes(token)) {
          return 'curl 该参数会写入或发送数据';
        }
        if ((token === '-X' || token === '--request') && next && !/^(GET|HEAD)$/i.test(next)) {
          return 'curl 只允许 GET/HEAD';
        }
        if ((token === '-o' || token === '--output') && next && next !== '/dev/null') {
          return 'curl 写文件需要确认';
        }
      }
      return null;
    }
    case 'wget': {
      const writes = tokens.some((token) => token === '--post-data' || token === '--post-file');
      if (writes) return 'wget 该参数会发送数据';
      if (!tokens.includes('--spider') && !hasAny(tokens, ['-O', '--output-document'])) {
        return 'wget 只允许 --spider 或输出到 /dev/null';
      }
      for (let i = 1; i < tokens.length; i += 1) {
        if (['-O', '--output-document'].includes(tokens[i]) && tokens[i + 1] && tokens[i + 1] !== '/dev/null') {
          return 'wget 写文件需要确认';
        }
      }
      return null;
    }
    case 'sed': {
      if (hasAny(tokens, ['-i', '--in-place'])) return 'sed -i 会修改文件';
      return null;
    }
    case 'awk': {
      const script = tokens.slice(1).join(' ');
      if (/system\s*\(|getline|\bprint(?:f)?\b[^;\n]*>|\|/.test(script)) {
        return 'awk 中包含执行或写入动作';
      }
      return null;
    }
    case 'fuser': {
      if (hasAny(tokens, ['-k', '-K', '--kill'])) return 'fuser 不允许终止进程';
      return null;
    }
    default:
      return null;
  }
}

export function evaluateReadOnly(command: string): PolicyDecision {
  const trimmed = command.trim();
  if (!trimmed) return { action: 'deny', risk: 'L0', reason: '空命令' };
  if (trimmed.length > 2000) return { action: 'deny', risk: 'L2', reason: '命令过长' };

  const scan = scanCommand(trimmed);
  if (scan.badMeta) {
    return { action: 'deny', risk: 'L2', reason: `只读模式不允许 shell 元字符：${scan.badMeta}` };
  }
  for (const segment of scan.segments) {
    const tokens = tokenize(segment);
    const reason = validateReadOnlySegment(tokens);
    if (reason) return { action: 'deny', risk: 'L2', reason };
  }
  return { action: 'allow', risk: 'L0', reason: '只读命令' };
}

interface ShellToken {
  type: 'word' | 'op';
  value: string;
  expansion?: boolean;
  glob?: boolean;
}

function findCommandSubEnd(command: string, start: number): number {
  if (command[start] !== '$' || command[start + 1] !== '(') return -1;
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (let i = start + 1; i < command.length; i += 1) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function findBacktickEnd(command: string, start: number): number {
  for (let i = start + 1; i < command.length; i += 1) {
    if (command[i] === '\\') {
      i += 1;
      continue;
    }
    if (command[i] === '`') return i + 1;
  }
  return -1;
}

function lexShell(command: string): ShellToken[] | null {
  const tokens: ShellToken[] = [];
  let word = '';
  let active = false;
  let expansion = false;
  let glob = false;
  let i = 0;
  const pushWord = () => {
    if (active) {
      tokens.push({ type: 'word', value: word, expansion, glob });
      word = '';
      active = false;
      expansion = false;
      glob = false;
    }
  };

  while (i < command.length) {
    const ch = command[i];
    // A newline separates commands in a remote shell; it is not just whitespace.
    if (ch === '\n') {
      pushWord();
      tokens.push({ type: 'op', value: ';' });
      i++;
      continue;
    }
    if (ch === '\r') return null;
    if (/\s/.test(ch)) {
      pushWord();
      i += 1;
      continue;
    }
    if (ch === '#' && !active) {
      while (i < command.length && command[i] !== '\n') i += 1;
      continue;
    }
    if (ch === "'") {
      active = true;
      i += 1;
      while (i < command.length && command[i] !== "'") word += command[i++];
      if (i >= command.length) return null;
      i += 1;
      continue;
    }
    if (ch === '"') {
      active = true;
      i += 1;
      while (i < command.length && command[i] !== '"') {
        if (command[i] === '\\' && i + 1 < command.length) {
          const next = command[i + 1];
          if (next === '\n' || next === '\r') return null;
          if (['$', '`', '"', '\\'].includes(next)) {
            word += next;
            i += 2;
            continue;
          }
          word += '\\';
          i++;
          continue;
        }
        if (command[i] === '$' || command[i] === '`') expansion = true;
        if (command[i] === '$' && command[i + 1] === '(') {
          const end = findCommandSubEnd(command, i);
          if (end < 0) return null;
          word += command.slice(i, end);
          i = end;
          continue;
        }
        word += command[i++];
      }
      if (i >= command.length) return null;
      i += 1;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= command.length || command[i + 1] === '\n' || command[i + 1] === '\r') return null;
      active = true;
      word += command[i + 1];
      i += 2;
      continue;
    }
    if (ch === '$' && command[i + 1] === '(') {
      expansion = true;
      const end = findCommandSubEnd(command, i);
      if (end < 0) return null;
      active = true;
      word += command.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '`') {
      expansion = true;
      const end = findBacktickEnd(command, i);
      if (end < 0) return null;
      active = true;
      word += command.slice(i, end);
      i = end;
      continue;
    }
    if (!active && /[0-9]/.test(ch) && (command[i + 1] === '>' || command[i + 1] === '<')) {
      const rest = command.slice(i);
      const dup = rest.match(/^\d+>&[\d-]+/) || rest.match(/^\d+<&[\d-]+/);
      if (dup) {
        tokens.push({ type: 'op', value: 'dup' });
        i += dup[0].length;
        continue;
      }
      const redir = rest.match(/^\d+(?:>>|>|<)/);
      if (redir) {
        tokens.push({ type: 'op', value: redir[0] });
        i += redir[0].length;
        continue;
      }
    }
    if (ch === '>' || ch === '<') {
      pushWord();
      if (ch === '>') {
        if (command[i + 1] === '>') {
          tokens.push({ type: 'op', value: '>>' });
          i += 2;
          continue;
        }
        if (command[i + 1] === '&') {
          const dup = command.slice(i).match(/^>&[\d-]+/);
          if (dup) {
            tokens.push({ type: 'op', value: 'dup' });
            i += dup[0].length;
            continue;
          }
        }
        tokens.push({ type: 'op', value: '>' });
        i += 1;
        continue;
      }
      if (command[i + 1] === '<') {
        if (command[i + 2] === '<') {
          tokens.push({ type: 'op', value: '<<<' });
          i += 3;
          continue;
        }
        tokens.push({ type: 'op', value: '<<' });
        i += 2;
        continue;
      }
      tokens.push({ type: 'op', value: '<' });
      i += 1;
      continue;
    }
    if (ch === '&') {
      if (command[i + 1] === '&') {
        pushWord();
        tokens.push({ type: 'op', value: '&&' });
        i += 2;
        continue;
      }
      if (command[i + 1] === '>') {
        pushWord();
        const redirect = command[i + 2] === '>' ? '&>>' : '&>';
        tokens.push({ type: 'op', value: redirect });
        i += redirect.length;
        continue;
      }
      pushWord();
      tokens.push({ type: 'op', value: '&' });
      i += 1;
      continue;
    }
    if (ch === '|') {
      pushWord();
      if (command[i + 1] === '|') {
        tokens.push({ type: 'op', value: '||' });
        i += 2;
      } else {
        tokens.push({ type: 'op', value: '|' });
        i += 1;
      }
      continue;
    }
    if (ch === ';' || ch === '\n') {
      pushWord();
      tokens.push({ type: 'op', value: ';' });
      i += 1;
      continue;
    }
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}') return null;
    if (ch === '$' || ch === '~') expansion = true;
    if (ch === '*' || ch === '?' || ch === '[') glob = true;
    active = true;
    word += ch;
    i += 1;
  }
  pushWord();
  return tokens;
}

function isReadOnlyWordWithSubstitutions(word: string, depth: number): boolean {
  if (depth > 8) return false;
  let i = 0;
  while (i < word.length) {
    if (word[i] === '$' && word[i + 1] === '(') {
      const end = findCommandSubEnd(word, i);
      if (end < 0) return false;
      const inner = word.slice(i + 2, end - 1);
      if (!isReadOnlyRwScript(inner, depth + 1)) return false;
      i = end;
      continue;
    }
    if (word[i] === '`') {
      const end = findBacktickEnd(word, i);
      if (end < 0) return false;
      const inner = word.slice(i + 1, end - 1);
      if (!isReadOnlyRwScript(inner, depth + 1)) return false;
      i = end;
      continue;
    }
    i += 1;
  }
  return true;
}

function isSafeOutputTarget(target: ShellToken): boolean {
  return !target.expansion && !target.glob && ['/dev/null', '/dev/stdout', '/dev/stderr'].includes(target.value);
}

function classifySimpleTokens(tokens: ShellToken[], depth: number): boolean {
  for (const token of tokens) {
    if (token.type === 'word' && !isReadOnlyWordWithSubstitutions(token.value, depth)) return false;
  }

  const commandWords: ShellToken[] = [];
  const commandTokens: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type === 'word') {
      commandWords.push(token);
      commandTokens.push(token.value);
      continue;
    }
    if (token.value === 'dup') continue;
    if (token.value === '<') {
      const target = tokens[i + 1];
      if (!target || target.type !== 'word') return false;
      i += 1;
      continue;
    }
    if (token.value === '<<' || token.value === '<<<') return false;
    if (token.value.endsWith('>')) {
      const target = tokens[i + 1];
      if (!target || target.type !== 'word' || !isSafeOutputTarget(target)) return false;
      i += 1;
      continue;
    }
    return false;
  }
  if (commandTokens.length === 0) return false;
  const consume = (count: number) => {
    if (commandWords.slice(0, count).some((word) => word.expansion || word.glob)) return false;
    commandWords.splice(0, count);
    commandTokens.splice(0, count);
    return true;
  };

  while (commandTokens.length > 0) {
    if (commandWords[0].expansion || commandWords[0].glob) return false;
    const head = commandName(commandTokens[0]);
    if (head === 'sudo') {
      let index = 1;
      while (index < commandTokens.length && commandTokens[index].startsWith('-')) {
        const flag = commandTokens[index];
        if (flag === '-n' || flag === '--non-interactive') {
          index += 1;
          continue;
        }
        if (flag === '--') {
          index += 1;
          break;
        }
        return false;
      }
      if (index >= commandTokens.length || !consume(index)) return false;
      continue;
    }
    if (head === 'timeout') {
      let index = 1;
      while (index < commandTokens.length && commandTokens[index].startsWith('-')) {
        const flag = commandTokens[index];
        if (['-s', '--signal', '-k', '--kill-after'].includes(flag)) {
          index += 2;
          continue;
        }
        if (
          flag.startsWith('--signal=') ||
          flag.startsWith('--kill-after=') ||
          flag === '--preserve-status' ||
          flag === '--foreground' ||
          flag === '-v' ||
          flag === '--verbose'
        ) {
          index += 1;
          continue;
        }
        return false;
      }
      if (index >= commandTokens.length) return false;
      if (!/^\d+(?:\.\d+)?[smhd]?$/.test(commandTokens[index])) return false;
      index += 1;
      if (index >= commandTokens.length) return false;
      if (!consume(index)) return false;
      continue;
    }
    // Environment changes can redirect a privileged command to another program.
    if (head === 'env') return false;
    if (head === 'nice') {
      let index = 1;
      if (commandTokens[index] === '-n') index += 2;
      else if (commandTokens[index]?.startsWith('--adjustment=') || /^-\d+$/.test(commandTokens[index] ?? '')) index += 1;
      if (index >= commandTokens.length) return false;
      if (!consume(index)) return false;
      continue;
    }
    if (head === 'bash' || head === 'sh') return false;
    break;
  }
  if (commandTokens.length === 0) return false;
  const head = commandName(commandTokens[0]);
  const textOnly = isSimpleReadCommand(head);
  for (const word of commandWords.slice(1)) {
    // Dynamic arguments can become extra flags or subcommands. For display-only
    // commands, statically checked substitutions and simple expansion are safe.
    if (word.expansion && !textOnly) return false;
    if (word.glob && !textOnly && !/^(?:\/|\.\/)/.test(word.value)) return false;
  }
  commandTokens[0] = head;
  return isReadOnlyCommand(commandTokens);
}

function classifyScriptTokens(input: ShellToken[], depth: number): boolean {
  let start = 0;
  let end = input.length;
  while (start < end && input[start].type === 'op' && input[start].value === ';') start += 1;
  while (end > start && input[end - 1].type === 'op' && input[end - 1].value === ';') end -= 1;
  const tokens = input.slice(start, end);
  if (tokens.length === 0) return true;

  if (tokens[0].type === 'word' && tokens[0].value === 'for') {
    const doIndex = tokens.findIndex((token) => token.type === 'word' && token.value === 'do');
    const last = tokens[tokens.length - 1];
    if (doIndex <= 1 || last.type !== 'word' || last.value !== 'done') return false;
    for (const token of tokens.slice(1, doIndex)) {
      if (token.type === 'op') {
        if (token.value !== ';') return false;
      } else if (!isReadOnlyWordWithSubstitutions(token.value, depth)) {
        return false;
      }
    }
    return classifyScriptTokens(tokens.slice(doIndex + 1, tokens.length - 1), depth);
  }

  let segment: ShellToken[] = [];
  const flush = (): boolean => {
    if (segment.length === 0) return true;
    const ok = classifySimpleTokens(segment, depth);
    segment = [];
    return ok;
  };
  for (const token of tokens) {
    if (token.type === 'op' && [';', '&&', '||', '|'].includes(token.value)) {
      if (!flush()) return false;
      continue;
    }
    if (token.type === 'op' && token.value === '&') return false;
    segment.push(token);
  }
  return flush();
}

function isReadOnlyRwScript(command: string, depth = 0): boolean {
  if (depth > 8) return false;
  const tokens = lexShell(command);
  if (!tokens) return false;
  return classifyScriptTokens(tokens, depth);
}

export function evaluateReadWrite(command: string): PolicyDecision {
  const trimmed = command.trim();
  if (!trimmed) return { action: 'deny', risk: 'L0', reason: '空命令' };
  if (trimmed.length > 8000) return { action: 'deny', risk: 'L3', reason: '命令过长' };

  for (const [pattern, why] of CATASTROPHIC) {
    if (pattern.test(trimmed)) {
      return { action: 'deny', risk: 'L3', reason: `禁止执行：${why}` };
    }
  }

  const interactiveHeads = new Set(['vim', 'vi', 'nano', 'emacs', 'less', 'more', 'watch', 'htop']);
  const heads = trimmed.split('|').map((part) => part.trim().split(/\s+/)[0] ?? '');
  if (heads.some((head) => interactiveHeads.has(head)) || /\bsudo\s+(vim|vi|nano|emacs|less|more|watch|htop)\b/.test(trimmed)) {
    return { action: 'deny', risk: 'L2', reason: '交互式命令无法在无人值守会话中执行' };
  }
  if (/\btail\b[^\n]*\s(-f|-F|--follow)\b/.test(trimmed) || /\bjournalctl\b[^\n]*\s(-f|--follow)\b/.test(trimmed)) {
    return { action: 'deny', risk: 'L2', reason: '不允许跟随模式（-f），会阻塞会话' };
  }
  if (/\bcrontab\s+-e\b/.test(trimmed)) {
    return { action: 'deny', risk: 'L2', reason: '不允许 crontab -e，请使用 crontab 文件或 /etc/cron.d' };
  }
  if (heads.includes('top') && !/\s-b(\s|$)/.test(trimmed)) {
    return { action: 'deny', risk: 'L2', reason: 'top 必须使用批处理模式（-b）' };
  }

  if (isReadOnlyRwScript(trimmed)) {
    return { action: 'allow', risk: 'L0', reason: '只读命令' };
  }
  return { action: 'approve', risk: 'L2', reason: '写入、执行或无法确认只读的操作需要确认' };
}

export function evaluate(command: string, mode: Mode): PolicyDecision {
  return mode === 'ro' ? evaluateReadOnly(command) : evaluateReadWrite(command);
}
