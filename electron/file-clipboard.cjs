const path = require('node:path');
const fs = require('node:fs');
const { spawn, execFile } = require('node:child_process');
const { createInterface } = require('node:readline');
const { promisify } = require('node:util');
const { createHash } = require('node:crypto');
const { app } = require('electron');

let binary;
let active;
const encode = name => Buffer.from(name, 'utf8').toString('base64');

// Prefer the helper created by the Windows build. A source checkout may
// also start directly, so keep a fallback outside the installation tree.
async function build(prebuild = false) {
  if (process.platform !== 'win32') {
    if (prebuild) return;
    throw new Error('资源管理器剪贴板需要 Windows');
  }
  const source = path.join(__dirname, 'FileClipboard.cs');
  const hash = createHash('sha256').update(await fs.promises.readFile(source)).digest('hex').slice(0, 16);
  const name = 'FileClipboard-' + hash + '.exe';
  const bundled = path.resolve(__dirname, '../server/dist', name);
  if (fs.existsSync(bundled)) return bundled;
  const errors = [];
  const roots = prebuild ? [path.dirname(bundled)] : [app.getPath('userData'), app.getPath('temp')];
  const framework = ['Framework64', 'Framework'].map(dir =>
    path.join(process.env.WINDIR, 'Microsoft.NET', dir, 'v4.0.30319', 'csc.exe')).find(p => fs.existsSync(p));
  if (!framework) throw new Error('Windows 缺少 .NET Framework 剪贴板编译工具，请修复 .NET Framework 4.x');
  for (const root of roots) {
    const dir = prebuild ? root : path.join(root, 'ssh-ai-clipboard-' + require('node:os').userInfo().username);
    const dest = path.join(dir, name);
    try {
      await fs.promises.mkdir(dir, { recursive: true });
      if (fs.existsSync(dest)) return dest;
      await promisify(execFile)(framework, ['/nologo', '/codepage:65001', '/target:exe', '/out:' + dest, source],
        { windowsHide: true, timeout: 30000 });
      return dest;
    } catch (e) {
      errors.push(e.stdout?.trim() || e.message);
    }
  }
  throw new Error('Windows 文件剪贴板组件构建失败：' + errors.join(' / '));
}

if (require.main === module) {
  build(true).catch(e => { console.error(e.message); process.exitCode = 1; });
}

async function helper() {
  if (!binary) binary = build().catch(error => { binary = null; throw error; });
  return binary;
}

function launch(exe, mode, items, receive, cleanup) {
  return new Promise((resolve, reject) => {
    const cache = path.join(require('node:os').tmpdir(), 'ssh-ai-paste-' + require('node:crypto').randomUUID());
    const proc = spawn(exe, [mode, String(process.pid), cache], { windowsHide: true });
    const lines = createInterface({ input: proc.stdout });
    let error = '';
    let ready = false;
    let exited = false;
    proc.stderr.on('data', chunk => { error += chunk; });
    proc.stdin.on('error', () => proc.kill());
    proc.on('error', reject);
    proc.once('close', code => {
      exited = true;
      if (active?.proc === proc) active = null;
      cleanup?.();
      // Explorer can still be finishing a paste after ownership changes.
      if (receive && fs.existsSync(cache)) {
        setTimeout(() => fs.promises.rm(cache, { recursive: true, force: true, maxRetries: 3 }).catch(() => {}), 60000).unref();
      }
      if (code || (receive && !ready)) reject(new Error(error || 'Windows 剪贴板不可用'));
      else resolve();
    });
    proc.stdin.write(items.length + '\n');
    for (const item of items) proc.stdin.write(encode(item.name) + ' ' + item.size + '\n');
    if (!receive) return proc.stdin.end();
    lines.on('line', async line => {
      if (line.startsWith('cache ')) return;
      if (line === 'ready') {
        ready = true;
        resolve(proc);
        return;
      }
      const [, index, offset, count] = line.split(' ').map(Number);
      try {
        if (!items[index] || !Number.isSafeInteger(offset) || offset < 0 || offset > items[index].size ||
            !Number.isInteger(count) || count < 1 || count > 131072) throw new Error('剪贴板读取范围错误');
        const data = await receive(items[index], offset, count);
        if (!exited) proc.stdin.write(data.toString('base64') + '\n');
      } catch {
        if (!exited) proc.stdin.write('\n');
      }
    });
  });
}

async function copyLocal(paths) {
  await launch(await helper(), 'local', paths.map(name => ({ name, size: 0 })));
  return paths.length;
}

async function copyRemote(owner, items, receive, cleanup) {
  const names = new Set();
  for (const item of items) {
    const key = item.name.toLowerCase();
    if (item.name.length > 259 || names.has(key)) throw new Error('文件名过长或在 Windows 中重名');
    names.add(key);
  }
  const proc = await launch(await helper(), 'remote', items, receive, cleanup);
  active = { proc, owner, items };
  return items.length;
}

async function read(owner, upload) {
  const { stdout } = await promisify(execFile)(await helper(), ['read'], { windowsHide: true, timeout: 10000 });
  const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
  if (lines[0] === 'remote') {
    if (active?.owner !== owner) throw new Error('请回到复制文件的 SSH 标签粘贴');
    if (upload) throw new Error('请在本地目录粘贴远端文件');
    return active.items.map(info => info.file);
  }
  if (!lines.length) throw new Error('请先复制文件');
  if (!upload) throw new Error('请在远端目录粘贴本地文件');
  return lines.map(line => Buffer.from(line, 'base64').toString('utf8'));
}

function release(owner) {
  if (active?.owner === owner) {
    active.proc.kill();
    active = null;
  }
}
module.exports = { copyLocal, copyRemote, release, read };
