// Read-only classification for the read/write account.
// Unknown commands and flags require approval.
const SIMPLE_READ_COMMANDS = new Set([
  'ls', 'cat', 'head', 'grep', 'egrep', 'fgrep', 'zgrep', 'zcat', 'bzcat',
  'df', 'du', 'free', 'uptime', 'uname', 'whoami', 'id', 'groups', 'cal', 'ps', 'pgrep',
  'netstat', 'lsblk', 'findmnt', 'stat', 'wc', 'cut', 'tr', 'readlink', 'realpath',
  'dirname', 'basename', 'which', 'whereis', 'type', 'getenforce', 'sestatus',
  'vmstat', 'iostat', 'mpstat', 'pidstat', 'nproc', 'lscpu', 'lsmem', 'lsusb', 'lspci',
  'echo', 'sleep', 'true', 'false', 'expr', 'seq',
  'base64', 'sha256sum', 'md5sum', 'cksum',
]);

export function isSimpleReadCommand(command: string): boolean {
  return SIMPLE_READ_COMMANDS.has(command);
}

export function commandName(token: string): string {
  return /^\/(?:usr\/(?:local\/)?)?s?bin\/([A-Za-z0-9_.+-]+)$/.exec(token)?.[1] ?? token;
}

interface Options {
  positionals: string[];
  flags: Set<string>;
  values: Map<string, string[]>;
}

// Recognize exact options, --name=value, and clustered short options.
function parseOptions(args: string[], booleanFlags: string, valueFlags = '', optionalFlags = ''): Options | undefined {
  const booleans = new Set(booleanFlags.split(/\s+/).filter(Boolean));
  const needsValue = new Set(valueFlags.split(/\s+/).filter(Boolean));
  const optional = new Set(optionalFlags.split(/\s+/).filter(Boolean));
  const separateValue = (arg: string | undefined): arg is string =>
    arg !== undefined && (!arg.startsWith('-') || arg === '-' || /^-\d+(?:\.\d+)?$/.test(arg));
  const result: Options = { positionals: [], flags: new Set(), values: new Map() };
  const addValue = (flag: string, value: string) => {
    result.flags.add(flag);
    const values = result.values.get(flag) ?? [];
    values.push(value);
    result.values.set(flag, values);
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      result.positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg === '-' || !arg.startsWith('-')) {
      result.positionals.push(arg);
      continue;
    }
    if (arg.startsWith('--')) {
      const equal = arg.indexOf('=');
      const flag = equal === -1 ? arg : arg.slice(0, equal);
      const value = equal === -1 ? undefined : arg.slice(equal + 1);
      if (booleans.has(flag)) {
        if (value !== undefined && value !== 'true' && value !== 'false') return undefined;
        if (value !== 'false') result.flags.add(flag);
        else result.flags.delete(flag);
      } else if (optional.has(flag)) {
        if (value === undefined) result.flags.add(flag);
        else addValue(flag, value);
      } else if (needsValue.has(flag)) {
        const next = value ?? args[++i];
        if (next === undefined || (value === undefined && !separateValue(next))) return undefined;
        addValue(flag, next);
      } else return undefined;
      continue;
    }
    if (booleans.has(arg) || optional.has(arg)) {
      result.flags.add(arg);
      continue;
    }
    if (needsValue.has(arg)) {
      const next = args[++i];
      if (!separateValue(next)) return undefined;
      addValue(arg, next);
      continue;
    }
    for (let j = 1; j < arg.length; j++) {
      const flag = '-' + arg[j];
      if (booleans.has(flag)) {
        result.flags.add(flag);
      } else if (needsValue.has(flag) || optional.has(flag)) {
        const attached = arg.slice(j + 1);
        if (!attached && optional.has(flag)) {
          result.flags.add(flag);
          break;
        }
        const next = attached || args[++i];
        if (next === undefined || (!attached && !separateValue(next))) return undefined;
        addValue(flag, next.replace(/^=/, ''));
        break;
      } else return undefined;
    }
  }
  return result;
}

function values(options: Options, ...flags: string[]): string[] {
  return flags.flatMap((flag) => options.values.get(flag) ?? []);
}

function queryCommand(args: string[], commands: string[], flags: string, valueFlags = ''): boolean {
  const parsed = parseOptions(args, flags, valueFlags);
  return !!parsed && commands.includes(parsed.positionals[0] ?? '');
}

function helmRead(args: string[]): boolean {
  const parsed = parseOptions(args,
    '--debug --all -a --all-namespaces -A --deployed --failed --pending --superseded --uninstalled --uninstalling --short -q --reverse -r --date -d --include-crds --skip-crds --is-upgrade --no-hooks --render-subchart-notes --release-name --skip-tests --help -h',
    '-n --namespace --kubeconfig --kube-context --kube-apiserver --kube-token --kube-as-user --kube-as-group --kube-ca-file --kube-tls-server-name -o --output --revision --filter -f --values --set --set-string --set-json --set-file --set-literal -s --show-only --kube-version --api-versions --version --max --offset --timeout',
  );
  if (!parsed) return false;
  const [command, subcommand, chart] = parsed.positionals;
  if (command === 'get') return ['all', 'values', 'manifest', 'hooks', 'notes', 'metadata'].includes(subcommand ?? '');
  if (command === 'show' || command === 'template') {
    const localChart = chart ?? subcommand ?? '';
    // Only local charts; no output directory, dependency updates or post-renderers.
    const local = localChart === '.' || localChart === '..' || /^(?:\/|\.{1,2}\/)/.test(localChart) || (!localChart.includes('://') && localChart.endsWith('.tgz'));
    return local && (command === 'template' || ['all', 'chart', 'values', 'readme', 'crds'].includes(subcommand ?? ''));
  }
  return ['list', 'ls', 'status', 'history', 'version', 'env'].includes(command ?? '');
}

function sedRead(args: string[]): boolean {
  const parsed = parseOptions(args, '-n --quiet --silent -E -r --regexp-extended -u --unbuffered -z --null-data --sandbox', '-e --expression');
  if (!parsed) return false;
  const scripts = values(parsed, '-e', '--expression');
  if (!scripts.length && parsed.positionals[0]) scripts.push(parsed.positionals[0]);
  if (!scripts.length) return false;
  // Common inline line-selection and substitution programs; exclude e/w/r,
  // script files and in-place editing.
  const selection = /^\s*(?:(?:\d+|\$|\/(?:\\.|[^\/\n])*\/)(?:\s*,\s*(?:\d+|\$|\/(?:\\.|[^\/\n])*\/))?\s*!?\s*)?(?:p|P|d|D|=|q)\s*$/;
  const substitution = /^\s*(?:(?:\d+|\$|\/(?:\\.|[^\/\n])*\/)(?:\s*,\s*(?:\d+|\$|\/(?:\\.|[^\/\n])*\/))?\s*!?\s*)?s\/(?:\\.|[^\/\n])*\/(?:\\.|[^\/\n])*\/[gpiI0-9]*\s*$/;
  return scripts.every((script) => script.split(';').every((part) => selection.test(part) || substitution.test(part)));
}

function awkRead(args: string[]): boolean {
  const parsed = parseOptions(args, '', '-F -v');
  if (!parsed || !parsed.positionals.length) return false;
  // Inline awk only; no file-loading options or command/output redirection.
  return !/system\s*\(|\bgetline\b|[>|@\\]/.test(parsed.positionals[0]);
}

function curlRead(args: string[]): boolean {
  const parsed = parseOptions(args,
    '-s --silent -S --show-error -I --head -L --location -k --insecure -f --fail -v --verbose -i --include -g --globoff -4 -6 --ipv4 --ipv6 --compressed --http1.1 --http2 -q --disable',
    '-H --header -X --request -o --output -m --max-time --connect-timeout -A --user-agent -u --user -w --write-out --retry --retry-delay --cacert --capath --cert --key --resolve --proxy -x',
  );
  return !!parsed &&
    values(parsed, '-X', '--request').every((method) => /^(GET|HEAD)$/i.test(method)) &&
    values(parsed, '-o', '--output').every((target) => target === '/dev/null') &&
    values(parsed, '-H', '--header').every((header) => !/^(?:@|x-http-method-override\s*:|x-method-override\s*:)/i.test(header)) &&
    values(parsed, '-w', '--write-out').every((format) => !format.startsWith('@') && !/%(?:output|header)\{/i.test(format));
}

function wgetRead(args: string[]): boolean {
  const parsed = parseOptions(args, '--spider -q --quiet -S --server-response --no-check-certificate -4 -6', '-O --output-document -T --timeout -t --tries --header');
  if (!parsed) return false;
  const output = values(parsed, '-O', '--output-document');
  return (parsed.flags.has('--spider') || output.length > 0) && output.every((target) => target === '/dev/null');
}

export function isReadOnlyCommand(tokens: string[]): boolean {
  const [head, ...args] = tokens;
  if (!head || tokens.length > 400) return false;
  if (SIMPLE_READ_COMMANDS.has(head)) return true;

  switch (head) {
    case 'printf':
      return !args.some((arg) => arg === '-v' || arg.startsWith('-v'));
    case 'test':
    case '[':
      return args.length > 0 && !args.some((arg) => arg === '-v' || arg === '-R');
    case 'kubectl':
      return queryCommand(args,
        ['get', 'describe', 'logs', 'top', 'explain', 'api-resources', 'api-versions', 'version', 'cluster-info'],
        '-A --all-namespaces --no-headers --show-labels --show-kind --show-managed-fields --ignore-not-found --server-print --previous -p --timestamps --all-containers --all-pods --prefix --allow-missing-template-keys --client --cached --namespaced --insecure-skip-tls-verify --containers',
        '-n --namespace --kubeconfig --context --cluster --user -s --server --token --as --as-group --request-timeout --certificate-authority --client-certificate --client-key -v --v -o --output -l --selector --field-selector --sort-by --template --tail --since --since-time --limit-bytes -c --container --chunk-size --subresource --api-version --verbs --api-group --pod-running-timeout --max-log-requests');
    case 'helm':
      return helmRead(args);
    case 'docker':
    case 'podman': {
      const parsed = parseOptions(args,
        '-a --all --no-trunc -q --quiet --size -s --no-stream --timestamps -t --details --digests --no-header --latest -l',
        '--format -f --filter --since --until --tail --type');
      if (!parsed) return false;
      const [command, subcommand] = parsed.positionals;
      const groupedQueries: Record<string, string[]> = {
        compose: ['ps', 'logs', 'config', 'images', 'top'],
        container: ['ls', 'logs', 'inspect', 'top', 'port', 'diff'],
        image: ['ls', 'inspect', 'history'],
        volume: ['ls', 'inspect'],
        network: ['ls', 'inspect'],
        system: ['df', 'info'],
      };
      if (groupedQueries[command]?.includes(subcommand)) return true;
      return ['ps', 'logs', 'images', 'inspect', 'version', 'info', 'port', 'top', 'diff'].includes(command) ||
        (command === 'stats' && parsed.flags.has('--no-stream'));
    }
    case 'crictl':
      return queryCommand(args,
        ['ps', 'pods', 'images', 'inspect', 'inspecti', 'inspectp', 'logs', 'stats', 'statsp', 'info', 'version', 'imagefsinfo'],
        '-a --all -q --quiet -v --verbose -D --debug --timestamps -t --no-trunc',
        '-r --runtime-endpoint -i --image-endpoint --timeout --config -o --output --name --state --id --pod --image --label --namespace --tail --since --limit-bytes');
    case 'systemctl':
      return queryCommand(args,
        ['status', 'is-active', 'is-enabled', 'is-failed', 'list-units', 'list-unit-files',
          'list-timers', 'list-sockets', 'list-dependencies', 'cat', 'show', 'get-default', 'is-system-running', 'help'],
        '-a --all --no-pager --no-legend -l --full --plain --quiet -q --user --system --reverse --failed --runtime',
        '-t --type --state -p --property --lines -n --output -o');
    case 'journalctl':
      return !!parseOptions(args,
        '--no-pager --no-hostname --quiet -q -r --reverse -x --catalog -k --dmesg --utc --list-boots --disk-usage --header --show-cursor --system --user --merge',
        '-u --unit --user-unit --since -S --until -U -p --priority -g --grep -o --output --identifier -t --file --directory --root --cursor --after-cursor --output-fields --case-sensitive',
        '-b --boot -n --lines');
    case 'top': {
      const parsed = parseOptions(args, '-b -H -c -i -S -w', '-n -d -p -u -U -o');
      return !!parsed && parsed.flags.has('-b') && values(parsed, '-n').some((count) => /^\d+$/.test(count) && Number(count) > 0);
    }
    case 'tar': {
      const parsed = parseOptions(args, '-t --list -v --verbose -z --gzip -j --bzip2 -J --xz', '-f --file');
      return !!parsed && (parsed.flags.has('-t') || parsed.flags.has('--list')) &&
        values(parsed, '-f', '--file').length === 1 && values(parsed, '-f', '--file').every((file) => !file.includes(':'));
    }
    case 'systemd-analyze':
      return args.length === 0 || ['time', 'blame', 'critical-chain', 'dump', 'dot', 'verify', 'security'].includes(args[0]) &&
        args.slice(1).every((arg) => !arg.startsWith('-') || ['--user', '--system', '--no-pager'].includes(arg));
    case 'sed':
      return sedRead(args);
    case 'awk':
      return awkRead(args);
    case 'jq':
      return !!parseOptions(args, '-r --raw-output -c --compact-output -s --slurp -n --null-input -e --exit-status -j --join-output -S --sort-keys -M --monochrome-output -C --color-output -R --raw-input --stream --unbuffered --ascii-output -a');
    case 'curl':
      return curlRead(args);
    case 'wget':
      return wgetRead(args);
    case 'tail':
      return !!parseOptions(args, '-q --quiet --silent -v --verbose -z --zero-terminated', '-n --lines -c --bytes');
    case 'sort':
      return !!parseOptions(args, '-n --numeric-sort -h --human-numeric-sort -r --reverse -u --unique -f --ignore-case -b --ignore-leading-blanks -V --version-sort -g --general-numeric-sort -d --dictionary-order -M --month-sort -s --stable -c --check -m --merge', '-k --key -t --field-separator -S --buffer-size');
    case 'uniq': {
      const parsed = parseOptions(args, '-c --count -d --repeated -u --unique -i --ignore-case -z --zero-terminated', '-f --skip-fields -s --skip-chars -w --check-chars');
      return !!parsed && parsed.positionals.length <= 1;
    }
    case 'find':
      return !args.some((arg) => ['-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls'].includes(arg));
    case 'ip': {
      const parsed = parseOptions(args, '-4 -6 -o --oneline -j --json -p --pretty -d --details -s --statistics -br --brief -h --human-readable', '-f --family');
      if (!parsed) return false;
      const [object, verb] = parsed.positionals;
      return ['addr', 'address', 'a', 'route', 'r', 'link', 'l', 'neigh', 'neighbor', 'n', 'rule', 'tunnel'].includes(object) &&
        (verb === undefined || ['show', 'list', 'get', 's', 'ls'].includes(verb));
    }
    case 'ss':
      return !!parseOptions(args, '-a --all -l --listening -n --numeric -t --tcp -u --udp -x --unix -p --processes -e --extended -i --info -m --memory -s --summary -4 -6 -H --no-header -r --resolve -o --options', '-f --family -A --query');
    case 'ifconfig':
      return args.length === 0 || (args.length === 1 && (args[0] === '-a' || /^[\w.:-]+$/.test(args[0]) && !args[0].startsWith('-')));
    case 'route':
      return !!parseOptions(args, '-n -e -v') && args.every((arg) => arg.startsWith('-'));
    case 'arp':
      return !!parseOptions(args, '-a -n -e -v');
    case 'hostname':
      return args.length === 0 || args.every((arg) => ['-f', '--fqdn', '-i', '-I', '-s', '--short', '-d', '--domain'].includes(arg));
    case 'date': {
      const parsed = parseOptions(args, '-u --utc -R --rfc-email -I --iso-8601', '-d --date -r --reference --rfc-3339');
      return !!parsed && parsed.positionals.every((arg) => arg.startsWith('+'));
    }
    case 'dmesg':
      return !!parseOptions(args, '-H --human -T --ctime -t --notime -x --decode -r --raw -k --kernel -u --userspace', '-l --level -f --facility --since --until --time-format --color');
    case 'fuser':
      return !!parseOptions(args, '-v --verbose -a --all -m --mount', '-n --namespace');
    case 'lsof':
      return !!parseOptions(args, '-n -P -t -l -i -4 -6 -U -a -b -w', '-p -u -c');
    case 'file':
      return !!parseOptions(args, '-b --brief -i --mime -L --dereference -h --no-dereference -z --uncompress -s --special-files -N --no-pad -k --keep-going', '-m --magic-file -f --files-from');
    case 'blkid':
      return !!parseOptions(args, '-p --probe', '-o --output -s --match-tag -U --uuid -L --label');
    case 'mount':
      return args.length === 0 || args.length === 1 && ['-l', '--show-labels'].includes(args[0]);
    case 'crontab':
      return args.length === 1 && args[0] === '-l';
    case 'hostnamectl':
    case 'timedatectl':
    case 'localectl':
      return args.length === 0 || args.every((arg) => ['status', '--no-pager', '--static', '--pretty', '--transient'].includes(arg));
    case 'ping':
      return !!parseOptions(args, '-n -q -4 -6', '-c -W -w -i -s -I') &&
        args.some((arg) => arg === '-c' || /^-c\d+$/.test(arg));
    case 'nginx':
      return args.every((arg) => ['-t', '-T', '-v', '-V', '-q'].includes(arg)) && args.some((arg) => ['-t', '-T', '-v', '-V'].includes(arg));
    case 'httpd':
    case 'apachectl':
      return args.length > 0 && args.every((arg) => ['-t', '-S', '-v', '-V', 'configtest'].includes(arg));
    case 'apt':
    case 'apt-cache':
      return ['list', 'search', 'show', 'policy'].includes(args[0]) && args.slice(1).every((arg) => !arg.startsWith('-') || ['--installed', '--upgradable', '-a', '--all-versions'].includes(arg));
    case 'yum':
    case 'dnf':
      return ['list', 'info', 'search', 'repolist', 'check-update'].includes(args[0]) && args.slice(1).every((arg) => !arg.startsWith('-'));
    case 'rpm':
      return /^-q[a-zA-Z]*$/.test(args[0] ?? '') && args.slice(1).every((arg) => !arg.startsWith('-'));
    case 'dpkg':
      return ['-l', '-L', '-s', '--list', '--status'].includes(args[0]) && args.slice(1).every((arg) => !arg.startsWith('-'));
    default:
      return false;
  }
}
