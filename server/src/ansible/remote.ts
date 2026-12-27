import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { SFTPWrapper } from 'ssh2';
import { resolveAccount, type AppContext } from '../context.js';
import { callback, worker } from './worker.js';
import { idOf, validPath, type Project } from './library.js';
import type { Job } from './jobs.js';

export const controller = { name: 'k8s-master', host: '192.168.1.4', username: 'ansiblesa' };
const base = '.ssh-ai-ansible';

export function inventory(job: Job) {
  const hosts = Object.fromEntries(
    job.targets.map((target) => [
      target.alias,
      target.host === controller.host
        ? { ansible_connection: 'local', ansible_python_interpreter: '{{ ansible_playbook_python }}' }
        : {
            ansible_host: target.host,
            ansible_port: target.port,
            ansible_user: controller.username,
            ansible_ssh_common_args: '-o BatchMode=yes',
          },
    ]),
  );
  return { all: { children: { targets: { hosts } } } };
}

function read(sftp: SFTPWrapper, file: string) {
  return new Promise<Buffer>((resolve, reject) => {
    sftp.readFile(file, (err, data) => (err ? reject(err) : resolve(data)));
  });
}

async function jsonFile(sftp: SFTPWrapper, file: string) {
  try {
    return JSON.parse((await read(sftp, file)).toString());
  } catch (err: any) {
    if (err.code === 2) return undefined;
    throw err;
  }
}

async function download(sftp: SFTPWrapper, remote: string, local: string, length: number) {
  const start = fs.existsSync(local) ? fs.statSync(local).size : 0;
  if (start >= length && fs.existsSync(local)) return;
  if (!length) {
    fs.writeFileSync(local, '', { mode: 0o600 });
    return;
  }
  await pipeline(
    sftp.createReadStream(remote, { start, end: length - 1 }),
    fs.createWriteStream(local, { flags: 'a', mode: 0o600 }),
  );
  if (fs.statSync(local).size < length) throw Error('文件传输中断，将继续同步');
}

export class Remote {
  constructor(private ctx: AppContext) {}

  private account() {
    const machine = this.ctx.store.data.machines.find(
      (m) => m.host === controller.host && m.name === controller.name,
    );
    if (!machine) throw Error('机器列表缺少 k8s-master（192.168.1.4）');
    const { credential, secret } = resolveAccount(this.ctx, machine, 'rw');
    if (credential.username !== controller.username) throw Error('k8s-master 的读写凭据需要使用 ansiblesa');
    if (!machine.hostFingerprint) throw Error('请先在机器列表测试 k8s-master 的读写连接');
    return [machine, 'rw', credential, secret] as const;
  }

  private async command(cmd: string) {
    const result = await this.ctx.ssh.run(...this.account(), cmd, 25000);
    if (result.code !== 0) throw Error(result.stderr.trim() || '管理节点命令失败');
    return result.stdout.trim();
  }

  private async transfer<T>(op: (sftp: SFTPWrapper) => Promise<T>) {
    return this.ctx.ssh.withClient(...this.account(), 300000, undefined, async (client) => {
      const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
        client.sftp((err, session) => (err ? reject(err) : resolve(session)));
      });
      try {
        return await op(sftp);
      } finally {
        sftp.end();
      }
    });
  }

  async stage(job: Job, project: Project) {
    const dir = base + '/' + idOf(job.id);
    await this.command('umask 077 && mkdir -p ' + base + ' && mkdir ' + dir + ' ' + dir + '/callbacks');
    await this.transfer(async (sftp) => {
      const upload = (name: string, text: string) =>
        new Promise<void>((resolve, reject) => {
          sftp.writeFile(dir + '/' + name, text, { mode: 0o600 }, (err) => (err ? reject(err) : resolve()));
        });
      await upload('worker.py', worker);
      await upload('callbacks/platform_status.py', callback);
      await upload(
        'request.json',
        JSON.stringify({
          entry: project.entry,
          files: project.files,
          mode: job.mode,
          inventory: inventory(job),
        }),
      );
    });
  }

  async launch(id: string) {
    const dir = base + '/' + idOf(id);
    await this.command('cd ' + dir + ' && python3 -I worker.py launch');
  }

  async sync(job: Job, folder: string) {
    const dir = base + '/' + idOf(job.id);
    const result = await this.transfer(async (sftp) => {
      const done = await jsonFile(sftp, dir + '/done.json');
      const progress = await jsonFile(sftp, dir + '/progress.json');
      const entries = await new Promise<import('ssh2').FileEntry[]>((resolve, reject) => {
        sftp.readdir(dir, (err, files) => (err ? reject(err) : resolve(files)));
      });
      const log = entries.find((e) => e.filename === 'output.log');
      if (log) await download(sftp, dir + '/output.log', path.join(folder, 'output.log'), log.attrs.size);
      if (done) {
        const artifacts: Job['artifacts'] = (await jsonFile(sftp, dir + '/artifacts.json')) ?? [];
        for (const [index, item] of artifacts.entries()) {
          item.pending = true;
          if (job.onDemand) continue;
          try {
            await download(
              sftp,
              dir + '/artifacts/' + validPath(item.name),
              path.join(folder, 'artifact-' + index),
              item.size,
            );
            item.pending = false;
          } catch {
            // Preserve the play result even if an individual attachment needs a later retry.
          }
        }
        job.artifacts = artifacts;
      }
      return { done, progress };
    }).catch((err) => {
      if (err.code === 2) return { done: { code: -2, ended: Date.now() }, progress: undefined };
      throw err;
    });
    if (!result.done && Date.now() - job.started > 30000) {
      const status = await this.command(
        'cd ' +
          dir +
          ' && if test -f done.json || (test -s started && kill -0 "$(cat started)" 2>/dev/null); then echo live; else echo stopped; fi',
      );
      if (status === 'stopped') return { ...result, done: { code: -1, ended: Date.now() } };
    }
    return result;
  }

  async fetchArtifact(job: Job, index: number, folder: string) {
    const item = job.artifacts[index];
    const remote = base + '/' + idOf(job.id) + '/artifacts/' + validPath(item.name);
    await this.transfer((sftp) => download(sftp, remote, path.join(folder, 'artifact-' + index), item.size));
  }

  async clean(id: string) {
    await this.command('rm -rf -- ' + base + '/' + idOf(id));
  }

  async importProject(source: string): Promise<Project> {
    if (!source?.startsWith('/') || source === '/' || source.includes('\0'))
      throw Error('请输入管理节点上的 YAML 或项目目录绝对路径');
    return this.transfer(async (sftp) => {
      const files: Record<string, string> = {};
      let bytes = 0;
      const root = path.posix.normalize(source).replace(/\/$/, '');
      if (!root || root.split('/').some((part) => part.startsWith('.')))
        throw Error('请选择非隐藏的项目文件或目录');
      async function visit(remote: string, relative: string) {
        const stat = await new Promise<import('ssh2').Stats>((resolve, reject) => {
          sftp.lstat(remote, (err, info) => (err ? reject(err) : resolve(info)));
        });
        if (stat.isDirectory()) {
          const entries = await new Promise<import('ssh2').FileEntry[]>((resolve, reject) => {
            sftp.readdir(remote, (err, items) => (err ? reject(err) : resolve(items)));
          });
          for (const { filename } of entries) {
            if (filename.startsWith('.')) continue;
            await visit(remote + '/' + filename, validPath(path.posix.join(relative, filename)));
          }
        } else if (stat.isFile()) {
          const filename = validPath(relative || path.posix.basename(remote));
          if (!relative && !/\.ya?ml$/i.test(filename)) throw Error('单文件导入只支持 YAML');
          bytes += stat.size;
          if (bytes > 32 * 1024 ** 2 || Object.keys(files).length >= 1000)
            throw Error('项目超过 32 MiB 或 1000 个文件');
          files[filename] = (await read(sftp, remote)).toString('base64');
        }
      }
      await visit(root, '');
      const names = Object.keys(files);
      const entry =
        names.find((n) => /^(main|site)\.ya?ml$/i.test(n)) ?? names.find((n) => /\.ya?ml$/i.test(n));
      if (!entry) throw Error('未找到 YAML 文件');
      return { name: path.posix.basename(root), entry, files };
    });
  }
}
