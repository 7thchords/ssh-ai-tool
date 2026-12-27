import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { Machine } from '../types.js';
import {
  idOf,
  loadProject,
  readJson,
  validate,
  writeJson,
  writeProject,
  type Book,
  type Project,
} from './library.js';
import { controller, type Remote } from './remote.js';

export type Target = Pick<Machine, 'id' | 'name' | 'host' | 'port'> & { alias: string };
type Mode = 'run' | 'check' | 'syntax';
interface Result {
  status: string;
  task?: string;
  location?: string;
  failure?: Record<string, string>;
  summary?: Record<string, number>;
}
export interface Job {
  id: string;
  book: Book;
  targets: Target[];
  mode: Mode;
  started: number;
  ended?: number;
  state: 'preparing' | 'running' | 'success' | 'partial' | 'failed' | 'skipped';
  code?: number;
  error?: string;
  progress: Record<string, Result>;
  artifacts: { name: string; size: number; pending?: boolean }[];
  onDemand: boolean;
  synced?: number;
  cleared?: boolean;
  expired?: boolean;
}

const day = 86400000;
export function selectTargets(ids: string[], machines: Machine[]): Target[] {
  if (!Array.isArray(ids) || !ids.length) throw Error('请至少选择一台机器');
  const aliases = new Set([
    'all',
    'targets',
    'localhost',
    'ungrouped',
    '__proto__',
    'constructor',
    'prototype',
  ]);
  const endpoints = new Set<string>();
  return ids.map((id) => {
    const m = machines.find((item) => item.id === id);
    if (!m) throw Error('目标机器已删除，请重新选择');
    const { name, host, port } = m;
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(host) && !isIP(host)) throw Error('无效的目标地址：' + host);
    if (/^(?:localhost(?:\.|$)|127\.|0\.|::|0:0:0:0:0:0:0:)/i.test(host) || /^\d+$/.test(host)) {
      throw Error(name + ' 使用回环或未指定地址，请填入从管理节点可访问的地址');
    }
    if (host === controller.host && name !== controller.name) throw Error('管理节点地址与目标重复');
    const endpoint = host === controller.host ? controller.host : host.toLowerCase() + ':' + port;
    if (endpoints.has(endpoint)) throw Error('重复目标：' + name);
    endpoints.add(endpoint);
    let alias = name;
    if (!/^[a-z0-9_][a-z0-9_.-]*$/i.test(name) || aliases.has(alias.toLowerCase()))
      alias = 'host_' + id.replaceAll('-', '');
    while (aliases.has(alias.toLowerCase())) alias += '_';
    aliases.add(alias.toLowerCase());
    return { id, name, host, port, alias };
  });
}

export class Jobs {
  readonly records: Job[] = [];
  private updating = false;
  private retryAfter = 0;
  private timer: NodeJS.Timeout;
  private closed = false;
  private pruning = false;

  constructor(
    readonly root: string,
    private remote: Pick<Remote, 'stage' | 'launch' | 'sync' | 'clean'>,
  ) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    for (const id of fs.readdirSync(root)) {
      if (id.startsWith('.removed-')) {
        this.clearRemoved(idOf(id.slice('.removed-'.length)));
        continue;
      }
      const meta = path.join(root, id, 'job.json');
      if (!fs.existsSync(meta)) continue;
      const job = readJson<Job>(meta);
      if (job.state === 'preparing') this.fail(job, '准备阶段中断，未启动任务');
      this.records.push(job);
    }
    this.records.sort((a, b) => b.started - a.started);
    this.timer = setInterval(() => this.tick(), 1500);
    this.timer.unref();
    this.tick();
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
  }

  folder(id: string) {
    return path.join(this.root, idOf(id));
  }

  get(id: string) {
    const job = this.records.find((item) => item.id === id);
    if (!job) throw Error('未找到执行记录');
    return job;
  }

  remove(id: string) {
    const job = this.get(id);
    if (!job.ended || job.state === 'preparing' || job.state === 'running') throw Error('运行中的任务不能删除');
    // Hide the entire record atomically, including its snapshot and downloads.
    const removed = path.join(this.root, '.removed-' + idOf(id));
    fs.renameSync(this.folder(id), removed);
    this.records.splice(this.records.indexOf(job), 1);
    this.clearRemoved(id);
    this.nextCleanup = 0;
  }

  private clearRemoved(id: string) {
    const removed = path.join(this.root, '.removed-' + idOf(id));
    const meta = path.join(removed, 'job.json');
    if (fs.existsSync(meta) && !readJson<Job>(meta).cleared) {
      fs.writeFileSync(path.join(this.root, '.cleanup-' + id), '');
    }
    fs.rmSync(removed, { recursive: true, force: true });
  }

  markCollected(job: Job, index: number) {
    job.artifacts[index].pending = false;
    this.save(job);
  }

  snapshot(job: Job) {
    return { ...job.book, ...loadProject(path.join(this.folder(job.id), 'project'), job.book) };
  }

  private save(job: Job) {
    writeJson(path.join(this.folder(job.id), 'job.json'), job);
  }

  private fail(job: Job, error: string) {
    job.state = 'failed';
    job.error = error;
    job.ended = Date.now();
    job.synced = Date.now();
    this.save(job);
  }

  start(project: Book & Project, targets: Target[], mode: Mode, onDemand = false) {
    if (this.records.some((j) => !j.ended)) throw Error('已有任务在执行，请等待结束');
    if (!['run', 'check', 'syntax'].includes(mode)) throw Error('执行模式无效');
    validate(project);
    const { files, ...book } = project;
    const job: Job = {
      id: randomUUID(),
      book,
      targets,
      mode,
      onDemand,
      started: Date.now(),
      state: 'preparing',
      progress: {},
      artifacts: [],
    };
    writeProject(path.join(this.folder(job.id), 'project'), project);
    this.save(job);
    this.records.unshift(job);
    this.updating = true;
    this.retryAfter = 0;
    void this.dispatch(job, project)
      .catch(console.error)
      .finally(() => {
        this.updating = false;
        this.tick();
      });
    return job;
  }

  private async dispatch(job: Job, project: Project) {
    try {
      await this.remote.stage(job, project);
      if (this.closed) throw Error('准备阶段中断');
      // Persist before dispatch so recovery only observes, never resubmits.
      job.state = 'running';
      this.save(job);
    } catch (err) {
      this.fail(job, String(err));
      await this.remote.clean(job.id).catch(() => {});
      return;
    }
    try {
      await this.remote.launch(job.id);
    } catch (err) {
      job.error = '启动结果待核实：' + String(err);
      this.save(job);
    }
  }

  private tick() {
    if (this.closed || this.updating || Date.now() < this.retryAfter) return;
    const active = this.records.find((j) => !j.ended);
    if (!active) {
      if (!this.pruning) {
        this.pruning = true;
        void this.prune()
          .catch(console.error)
          .finally(() => {
            this.pruning = false;
          });
      }
      return;
    }
    this.updating = true;
    void this.refresh(active)
      .catch((err) => {
        active.error = '同步中断，正在自动重连。' + String(err);
        this.retryAfter = Date.now() + 8000;
      })
      .finally(() => {
        this.updating = false;
      });
  }

  private async refresh(job: Job) {
    const { done, progress } = await this.remote.sync(job, this.folder(job.id));
    if (progress) job.progress = progress;
    if (!done) {
      if (job.error?.startsWith('同步中断')) delete job.error;
      return;
    }
    job.code = done.code;
    job.ended = done.ended;
    job.synced = Date.now();
    delete job.error;
    const ok = job.targets.filter((t) => job.progress[t.alias]?.summary?.ok).length;
    const missed = job.targets.filter((t) => !job.progress[t.alias]?.summary);
    const failed = job.targets.some((t) => ['failed', 'unreachable'].includes(job.progress[t.alias]?.status));
    if (done.code !== 0 || (job.mode !== 'syntax' && (missed.length || failed))) {
      const passed = job.targets.some(
        (t) => job.progress[t.alias]?.status === 'ok' && job.progress[t.alias]?.summary,
      );
      job.state = passed && (failed || missed.length) ? 'partial' : 'failed';
      if (done.code === -2) job.error = '管理节点上的任务目录已丢失，无法确认执行结果';
      else if (done.code === -1) job.error = '管理节点进程已停止，未返回结束标记，请检查日志';
      else if (!done.code && missed.length)
        job.error = '缺少执行结果：' + missed.map((t) => t.name).join('、') + '。请核对 hosts 与任务日志';
      else if (!failed) job.error = '执行失败，请查看日志（退出码 ' + done.code + '）';
    } else {
      job.state = 'success';
      if (job.mode !== 'syntax' && !ok) job.state = 'skipped';
    }
    try {
      this.save(job);
    } catch (err) {
      // Keep observing a finished remote job until its local record is durable.
      job.state = 'running';
      delete job.ended;
      delete job.synced;
      throw err;
    }
  }

  private nextCleanup = 0;
  private async prune() {
    if (Date.now() < this.nextCleanup) return;
    this.nextCleanup = Date.now() + 3600000;
    for (const name of fs.readdirSync(this.root)) {
      if (this.closed) return;
      if (!name.startsWith('.cleanup-')) continue;
      try {
        await this.remote.clean(idOf(name.slice('.cleanup-'.length)));
        fs.unlinkSync(path.join(this.root, name));
      } catch {
        this.nextCleanup = Date.now() + 600000;
        break;
      }
    }
    for (const job of this.records) {
      if (!job.synced || this.closed) continue;
      const age = Date.now() - job.synced;
      if (!job.expired && age >= 90 * day) {
        fs.rmSync(path.join(this.folder(job.id), 'output.log'), { force: true });
        job.expired = true;
        this.save(job);
      }
      if (!job.cleared && age >= 7 * day) {
        try {
          await this.remote.clean(job.id);
          if (!this.records.includes(job)) continue;
          job.cleared = true;
          this.save(job);
        } catch {
          this.nextCleanup = Date.now() + 600000;
          return;
        }
      }
    }
  }
}
