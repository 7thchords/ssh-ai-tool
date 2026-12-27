import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { Library, type Book, type Project } from '../ansible/library.js';
import { Jobs, selectTargets, type Job } from '../ansible/jobs.js';
import { PlayChats } from '../ansible/chats.js';
import { registerAssistant } from '../ansible/assistant.js';
import { controller, Remote } from '../ansible/remote.js';

type ById = { Params: { id: string } };
type Start = {
  selected: Omit<Job['targets'][number], 'alias'>[];
  bookId: string;
  revision: string;
  mode: Job['mode'];
  snapshotId?: string;
  onDemand?: boolean;
};

export function registerAnsible(app: FastifyInstance, ctx: AppContext, dataDir: string) {
  const root = path.join(dataDir, 'ansible');
  const library = new Library(path.join(root, 'playbooks'));
  const chats = new PlayChats(path.join(root, 'assistant'));
  const remote = new Remote(ctx);
  const jobs = new Jobs(path.join(root, 'history'), remote);
  app.addHook('preClose', async () => jobs.close());
  app.register(
    async (routes) => {
      routes.addHook('onRequest', async (req, reply) => {
        const { host, origin } = req.headers;
        if (
          !host ||
          !/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(host) ||
          (origin && origin !== 'http://' + host) ||
          (req.method !== 'GET' && !req.headers['content-type']?.startsWith('application/json'))
        ) {
          return reply.code(403).send({ error: '请从平台内发起请求' });
        }
        reply.header('Cache-Control', 'no-store');
        reply.header('X-Content-Type-Options', 'nosniff');
      });
      routes.setErrorHandler((err, _req, reply) => {
        reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      });
      registerAssistant(routes, ctx, chats, library);
      routes.get('/assistant/drafts', async () => chats.drafts(library.list()));
      routes.get<ById>('/assistant/:id', async (req) => chats.read(req.params.id));
      routes.delete<ById>('/assistant/:id', async (req) => {
        chats.remove(req.params.id);
        return { ok: true };
      });
      routes.delete<{ Params: { id: string; messageId: string } }>('/assistant/:id/:messageId', async (req) => {
        chats.remove(req.params.id, req.params.messageId);
        return { ok: true };
      });
      routes.get('/overview', async () => ({
        controller,
        books: library.list(),
        jobs: jobs.records.map(({ progress, artifacts, ...job }) => ({
          ...job,
          failed: job.targets.filter((t) => ['failed', 'unreachable'].includes(progress[t.alias]?.status))
            .length,
        })),
      }));
      routes.get<ById>('/books/:id', async (req) => library.get(req.params.id));
      routes.post<{ Body: Project & Partial<Book> }>('/books', { bodyLimit: 48 * 1024 ** 2 }, async (req) => {
        const book = library.save(req.body);
        if (!req.body.id) chats.finishDraft(book.id);
        return book;
      });
      routes.delete<ById>('/books/:id', async (req) => {
        library.remove(req.params.id);
        chats.remove(req.params.id);
        return { ok: true };
      });
      routes.post<{ Body: { path: string } }>('/import', async (req) => remote.importProject(req.body.path));
      routes.post<{ Body: Start }>('/jobs', async (req) => {
        const { selected, bookId, revision, mode, snapshotId } = req.body;
        const previous = snapshotId ? jobs.get(snapshotId) : undefined;
        const project = previous ? jobs.snapshot(previous) : library.get(bookId);
        if (revision !== project.revision) throw Error('Playbook 已更改，请刷新后确认');
        const targets = selectTargets(
          selected.map((m) => m.id),
          ctx.store.data.machines,
        );
        for (const [i, target] of targets.entries()) {
          const shown = selected[i];
          if (target.name !== shown.name || target.host !== shown.host || target.port !== shown.port)
            throw Error('机器信息已变化，请重新选择机器');
        }
        if (
          previous &&
          targets.some(
            (t) =>
              !previous.targets.some(
                (old) => old.id === t.id && old.name === t.name && old.host === t.host && old.port === t.port,
              ),
          )
        )
          throw Error('机器地址已变化，请新建任务');
        return jobs.start(project, targets, mode, req.body.onDemand === true);
      });
      routes.get<ById>('/jobs/:id/snapshot', async (req) => jobs.snapshot(jobs.get(req.params.id)));
      routes.get<ById>('/jobs/:id', async (req) => {
        const job = jobs.get(req.params.id);
        const file = path.join(jobs.folder(job.id), 'output.log');
        let log = '';
        let truncated = false;
        if (fs.existsSync(file)) {
          const length = fs.statSync(file).size;
          const bytes = Buffer.alloc(Math.min(length, 128 * 1024));
          const fd = fs.openSync(file, 'r');
          try {
            const n = fs.readSync(fd, bytes, 0, bytes.length, length - bytes.length);
            log = bytes.subarray(0, n).toString();
            truncated = length > bytes.length;
          } finally {
            fs.closeSync(fd);
          }
        }
        return { ...job, log, truncated };
      });
      const downloads = new Map<string, Promise<void>>();
      routes.delete<ById>('/jobs/:id', async (req) => {
        const id = req.params.id;
        if ([...downloads.keys()].some((key) => key.startsWith(id + ':')))
          throw Error('正在取回采集文件，请稍后再删除');
        jobs.remove(id);
        return { ok: true };
      });
      routes.post<{ Params: { id: string; index: string } }>('/jobs/:id/collect/:index', async (req) => {
        const { id, index } = req.params;
        const job = jobs.get(id);
        const item = job.artifacts[Number(index)];
        if (!job.ended || !item || !/^\d+$/.test(index)) throw Error('无效的附件');
        if (!item.pending) return { ok: true };
        if (job.cleared) throw Error('远端文件已过保留期');
        const key = id + ':' + Number(index);
        if (!downloads.has(key)) {
          const pending = remote
            .fetchArtifact(job, Number(index), jobs.folder(id))
            .then(() => jobs.markCollected(job, Number(index)))
            .finally(() => downloads.delete(key));
          downloads.set(key, pending);
        }
        await downloads.get(key);
        return { ok: true };
      });
      routes.get<{ Params: { id: string; index: string } }>('/jobs/:id/download/:index', async (req, reply) => {
        const { id, index } = req.params;
        const job = jobs.get(id);
        const artifact = job.artifacts[Number(index)];
        const log = index === 'log';
        if (!log && (!artifact || artifact.pending || !/^\d+$/.test(index))) throw Error('附件不存在');
        const name = log ? 'ansible-' + id + '.log' : path.posix.basename(artifact.name);
        const file = path.join(jobs.folder(id), log ? 'output.log' : 'artifact-' + index);
        if (!fs.existsSync(file)) throw Error('文件不存在或已过期');
        reply
          .type('application/octet-stream')
          .header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(name));
        return reply.send(fs.createReadStream(file));
      });
    },
    { prefix: '/api/ansible' },
  );
}
