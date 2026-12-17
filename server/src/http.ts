import { execFileSync } from 'node:child_process';
import { fetch as undiciFetch, ProxyAgent } from 'undici';

type FetchInit = Record<string, any>;

const agents = new Map<string, ProxyAgent>();
let cachedProxy: string | null | undefined;

function normalizeProxy(raw: string): string | null {
  let value = raw.trim();
  if (!value) return null;

  // Windows can store "http=host:port;https=host:port".
  if (value.includes(';')) {
    const parts = value
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean);
    const picked =
      parts.find((part) => /^https=/i.test(part)) ??
      parts.find((part) => /^http=/i.test(part)) ??
      parts.find((part) => /^all=/i.test(part));
    if (picked) value = picked.replace(/^[^=]+=/, '').trim();
  }

  if (!value) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `http://${value}`;
  return value;
}

function windowsSystemProxy(): string | null {
  if (process.platform !== 'win32') return null;
  try {
    const output = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', windowsHide: true },
    );
    if (!/ProxyEnable\s+REG_DWORD\s+0x1/i.test(output)) return null;
    const match = output.match(/ProxyServer\s+REG_SZ\s+(.+)/i);
    return match ? normalizeProxy(match[1]) : null;
  } catch {
    return null;
  }
}

function configuredProxy(): string | null {
  if (cachedProxy !== undefined) return cachedProxy;

  const env = process.env;
  const raw =
    env.HTTPS_PROXY ||
    env.https_proxy ||
    env.HTTP_PROXY ||
    env.http_proxy ||
    env.ALL_PROXY ||
    env.all_proxy;

  cachedProxy = raw ? normalizeProxy(raw) : windowsSystemProxy();
  return cachedProxy;
}

function shouldBypass(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return true;

  const noProxy = process.env.NO_PROXY || process.env.no_proxy || '';
  for (const raw of noProxy.split(',')) {
    const item = raw.trim().toLowerCase();
    if (!item) continue;
    if (item === '*') return true;
    const suffix = item.startsWith('.') ? item : `.${item}`;
    if (host === item.replace(/^\./, '') || host.endsWith(suffix)) return true;
  }
  return false;
}

/**
 * outbound model requests go through the system/env proxy when one is
 * configured. Node's built-in fetch does not use the Windows proxy, so this
 * wrapper is needed for machines where browsers work through a local proxy.
 */
export function fetchWithProxy(url: string, init: FetchInit = {}): Promise<any> {
  let hostname = '';
  try {
    hostname = new URL(url).hostname;
  } catch {
    /* let fetch report the invalid URL */
  }

  const proxy = hostname && !shouldBypass(hostname) ? configuredProxy() : null;
  if (!proxy) return fetch(url, init as RequestInit);

  let agent = agents.get(proxy);
  if (!agent) {
    agent = new ProxyAgent(proxy);
    agents.set(proxy, agent);
  }
  return undiciFetch(url, { ...init, dispatcher: agent } as any);
}
