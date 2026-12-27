const fs = require('node:fs');
const { promises: disk } = fs;
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const desktop = require('./file-clipboard.cjs');

const sessions = new Map();
const drives = '此电脑';
const busy = task => ['queued', 'running', 'conflict'].includes(task.state);
const message = e => ({ 2: '路径不存在', 3: '账号无访问权限', EACCES: '无访问权限', EPERM: '无操作权限', ENOSPC: '磁盘空间不足' })[e.code] || e.message;
const call = run => new Promise((resolve, reject) => {
  run((error, result) => error ? reject(error) : resolve(result));
});

function checkName(name, windows) {
  if (!name || name === '.' || name === '..' || /[\/\0]/.test(name) ||
      (windows && (/[\\<>:"|?*\x00-\x1f]|[ .]$/.test(name) ||
       /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)))) {
    throw new Error('目标系统不支持此文件名：' + name);
  }
}

function fileInfo(file, stats, remote) {
  const name = (remote ? path.posix : path).basename(file);
  if (!stats.isFile() || stats.isSymbolicLink()) throw new Error('请选择普通文件：' + name);
  if (!Number.isSafeInteger(stats.size) || stats.size < 0) throw new Error('文件大小无效');
  return { file, name, size: stats.size };
}

async function listLocal(dir, directoriesOnly) {
  if (dir === drives && process.platform === 'win32') {
    const roots = await Promise.all(Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', async letter => {
      const name = letter + ':\\';
      try { await disk.access(name); return { name, dir: true }; } catch { return null; }
    }));
    return { path: drives, parent: '', entries: roots.filter(Boolean) };
  }
  if (!dir) dir = os.homedir();
  if (!path.isAbsolute(dir) || /^\\\\[.?]\\/.test(dir)) throw new Error('请输入本地绝对路径');
  dir = path.resolve(dir);
  const names = await disk.readdir(dir, { withFileTypes: true });
  if (directoriesOnly) {
    const entries = names.filter(f => f.isDirectory()).map(f => ({ name: f.name, dir: true }));
    return { path: dir, parent: path.dirname(dir) === dir ? drives : path.dirname(dir), entries };
  }
  const entries = [];
  for (let i = 0; i < names.length; i += 48) {
    const part = await Promise.all(names.slice(i, i + 48).map(async item => {
      if (item.isDirectory()) return { name: item.name, dir: true };
      if (item.isSymbolicLink()) return { name: item.name, link: true };
      const stats = await disk.lstat(path.join(dir, item.name)).catch(() => null);
      return { name: item.name, size: stats?.size, link: !stats?.isFile() };
    }));
    entries.push(...part);
  }
  return { path: dir, parent: path.dirname(dir) === dir ? drives : path.dirname(dir), entries };
}

class Session {
  constructor(client) {
    this.client = client;
    this.jobs = [];
    this.closed = false;
    this.owner = randomUUID();
    this.disconnect = () => this.close();
    client.once('close', this.disconnect);
    client.once('terminal-ended', this.disconnect);
  }

  async channel() {
    if (this.closed) throw new Error('文件传输已关闭');
    const sftp = await call(cb => this.client.sftp(cb));
    if (this.closed) {
      sftp.end();
      throw new Error('连接已关闭');
    }
    sftp.on('error', () => sftp.end());
    return sftp;
  }

  async browse() {
    if (!this.browser) {
      const opening = this.channel().then(sftp => {
        sftp.once('close', () => {
          if (this.browser === opening) this.browser = undefined;
        });
        return sftp;
      });
      this.browser = opening;
      opening.catch(() => { if (this.browser === opening) this.browser = undefined; });
    }
    return this.browser;
  }

  async list(remote, dir, directoriesOnly) {
    if (!remote) return listLocal(dir, directoriesOnly);
    const sftp = await this.browse();
    const real = await call(cb => sftp.realpath(dir || '.', cb));
    const files = await call(cb => sftp.readdir(real, cb));
    const entries = files.filter(f => f.filename !== '.' && f.filename !== '..' && !/[\/\0]/.test(f.filename))
      .map(({ filename: name, attrs }) => ({ name, dir: attrs.isDirectory(), link: !attrs.isDirectory() && !attrs.isFile(), size: attrs.size }));
    return { path: real, parent: real === '/' ? '' : path.posix.dirname(real), entries };
  }

  // Ctrl+V can arrive before remote lstat and OLE ownership finish.
  // Serialize offers so a quick paste cannot use the previous selection.
  async copy(remote, dir, names) {
    const previous = this.copying;
    const operation = (async () => {
      if (previous) await previous.catch(() => {});
      if (this.closed) throw new Error('会话已关闭');
      return this.offer(remote, dir, names);
    })();
    this.copying = operation;
    try { return await operation; }
    finally {
      if (this.copying === operation) this.copying = undefined;
      if (this.closed) desktop.release(this.owner);
    }
  }

  async offer(remote, dir, names) {
    if (!Array.isArray(names) || !names.length || names.length > 4096 || dir === drives || !dir) throw new Error('请先选择要复制的文件');
    const items = names.map(name => {
      checkName(name, !remote);
      return (remote ? path.posix : path).join(dir, name);
    });
    if (!remote) {
      for (const file of items) fileInfo(file, await disk.lstat(file), false);
      return desktop.copyLocal(items);
    }
    const sftp = await this.browse();
    const files = [];
    for (const file of items) {
      const info = fileInfo(file, await call(cb => sftp.lstat(file, cb)), true);
      checkName(info.name, true);
      files.push(info);
    }
    return desktop.copyRemote(this.owner, files, async (info, offset, count) => {
      const { file, size, name } = info;
      if (this.closed) throw new Error('SSH 已断开');
      let job = info.job;
      if (!job || job.state === 'done') {
        job = this.add({ name, size, file, target: 'Windows 资源管理器', external: true, upload: false });
        info.job = job;
        job.state = 'running';
        job.start = Date.now();
      }
      if (job.state !== 'running') throw new Error('传输已终止');
      try {
        if (!info.handle) info.handle = await call(cb => sftp.open(file, 'r', cb));
        const bytes = Buffer.alloc(Math.min(count, size - offset));
        const n = bytes.length ? await call(cb => sftp.read(info.handle, bytes, 0, bytes.length, offset, cb)) : 0;
        if (!n && offset < size) throw new Error('远端文件已变化');
        job.bytes = offset + n;
        if (job.bytes === size) {
          job.state = 'done';
          const handle = info.handle;
          info.handle = null;
          if (handle) sftp.close(handle, () => {});
        }
        return bytes.subarray(0, n);
      } catch (e) {
        if (job.state !== 'cancelled') Object.assign(job, { state: 'failed', error: message(e) });
        throw e;
      }
    }, () => {
      for (const info of files) {
        if (info.handle) sftp.close(info.handle, () => {});
        if (info.job?.state === 'running') info.job.state = 'cancelled';
      }
    });
  }

  add(fields) {
    const job = { id: randomUUID(), bytes: 0, state: 'queued', ...fields };
    this.jobs.push(job);
    return job;
  }

  async paste(upload, dir) {
    if (dir === drives || !(upload ? path.posix : path).isAbsolute(dir)) throw new Error('请先进入目标文件夹');
    if (this.copying) await this.copying;
    const items = await desktop.read(this.owner, upload);
    if (this.closed) throw new Error('会话已关闭');
    const batch = items.map(file => {
      const name = (upload ? path : path.posix).basename(file);
      checkName(name, !upload);
      const target = (upload ? path.posix : path).join(dir, name);
      return { name, file, target, upload, size: 0 };
    });
    for (const fields of batch) this.add(fields);
    this.run();
    return batch.length;
  }

  async transfer(job) {
    const { upload, target, file } = job;
    const signal = job.controller.signal;
    const sftp = await this.channel();
    const dest = upload ? path.posix : path;
    const temp = dest.join(dest.dirname(target), '.ssh-ai-' + randomUUID() + '.part');
    let created = false;
    try {
      signal.throwIfAborted();
      const stat = name => call(cb => sftp.lstat(name, cb));
      const source = upload ? await disk.lstat(file) : await stat(file);
      job.size = fileInfo(file, source, !upload).size;
      const existing = await (upload ? stat(target) : disk.lstat(target)).catch(e => {
        if (e.code !== 2 && e.code !== 'ENOENT') throw e;
      });
      signal.throwIfAborted();
      if (existing) {
        if (!existing.isFile()) throw new Error('目标已存在同名目录或链接');
        if (!job.overwrite) {
          job.state = 'conflict';
          return;
        }
      }
      const input = upload ? fs.createReadStream(file) : sftp.createReadStream(file);
      const flags = { flags: 'wx', mode: 0o600 };
      const output = upload ? sftp.createWriteStream(temp, flags) : fs.createWriteStream(temp, flags);
      output.once('open', () => { created = true; });
      const meter = new Transform({
        transform(chunk, encoding, done) {
          job.bytes += chunk.length;
          done(null, chunk);
        },
      });
      await pipeline(input, meter, output, { signal });
      if (job.bytes !== job.size) throw new Error('传输期间源文件大小发生变化');
      signal.throwIfAborted();
      if (upload) {
        if (existing) await call(cb => sftp.ext_openssh_rename(temp, target, cb));
        else await call(cb => sftp.rename(temp, target, cb));
      } else if (existing) {
        await disk.rename(temp, target);
      } else {
        await disk.link(temp, target);
        await disk.unlink(temp);
      }
      created = false;
      job.state = 'done';
    } finally {
      if (created) {
        if (upload) await call(cb => sftp.unlink(temp, cb)).catch(() => {});
        else await disk.unlink(temp).catch(() => {});
      }
      sftp.end();
    }
  }

  async run() {
    if (this.running || this.closed) return;
    this.running = true;
    try {
      for (const job of this.jobs) {
        if (this.closed || job.state === 'conflict') break;
        if (job.external || job.state !== 'queued') continue;
        job.controller = new AbortController();
        job.start = Date.now();
        job.state = 'running';
        try {
          await this.transfer(job);
        } catch (e) {
          job.state = job.controller.signal.aborted ? 'cancelled' : 'failed';
          job.error = message(e);
        } finally {
          delete job.controller;
        }
        if (job.state === 'conflict') break;
      }
    } finally {
      this.running = false;
      if (this.jobs.some(j => j.state === 'queued') && !this.jobs.some(j => j.state === 'conflict')) this.run();
    }
  }

  control(id, op) {
    const job = this.jobs.find(item => item.id === id);
    if (!job) return;
    if (op === 'cancel' && busy(job)) {
      if (job.external) desktop.release(this.owner);
      job.controller?.abort();
      job.state = 'cancelled';
    } else if (job.state === 'conflict' && op === 'skip') job.state = 'skipped';
    else if (job.state === 'conflict' && op === 'overwrite') {
      job.overwrite = true;
      job.state = 'queued';
    } else if (job.state === 'conflict' && op === 'rename') {
      const target = job.upload ? path.posix : path;
      const ext = target.extname(job.target);
      const base = target.basename(job.target, ext);
      job.name = base + ' - 副本' + ext;
      job.target = target.join(target.dirname(job.target), job.name);
      job.state = 'queued';
    } else if (job.state === 'failed' && op === 'retry' && !job.external) {
      Object.assign(job, { state: 'queued', overwrite: false, bytes: 0, error: '' });
    }
    this.run();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.client.off('close', this.disconnect);
    this.client.off('terminal-ended', this.disconnect);
    sessions.delete(this.client);
    desktop.release(this.owner);
    for (const job of this.jobs) job.controller?.abort();
    this.browser?.then(sftp => sftp.end(), () => {});
  }
}

async function request(client, action, params = {}) {
  if (!client) throw new Error('SSH 连接已断开');
  let session = sessions.get(client);
  if (!session) {
    if (action !== 'list') return [];
    session = new Session(client);
    sessions.set(client, session);
  }
  switch (action) {
    case 'list': return session.list(params.remote, params.path, params.directoriesOnly);
    case 'copy': return session.copy(params.remote, params.path, params.names);
    case 'paste': return session.paste(params.remote, params.path);
    case 'control': return session.control(params.id, params.op);
    case 'jobs': return session.jobs.map(({ controller, file, ...job }) => job);
    case 'close':
      if (!params.force && session.jobs.some(busy)) return false;
      session.close();
      return true;
    default: throw new Error('无效的传输请求');
  }
}

function shutdown() {
  for (const session of sessions.values()) session.close();
}

function hasWork(client) {
  return [...sessions.values()].some(s => (!client || s.client === client) && s.jobs.some(busy));
}
module.exports = { request, shutdown, hasWork };
