import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { registerAnsible } from '../dist/routes/ansible.js';
import { PlayChats, historyContext, message } from '../dist/ansible/chats.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { Jobs, selectTargets } from '../dist/ansible/jobs.js';
import { Library } from '../dist/ansible/library.js';
import { inspectSuggestion } from '../dist/ansible/assistant.js';
import { inventory } from '../dist/ansible/remote.js';

test('AI suggestions must contain one complete play list targeting all selected machines', () => {
  const all = '- hosts: all\n  tasks: []\n';
  const fenced = (body) => '建议如下\n```yaml\n' + body + '```';
  assert.equal(inspectSuggestion(fenced(all)).code, all);
  assert.equal(inspectSuggestion('---\n' + all + all).code, '---\n' + all + all);
  assert.match(inspectSuggestion(fenced(all + '- hosts: web\n  tasks: []\n')).warning, /第 2 个 play/);
  assert.ok(inspectSuggestion(fenced('- name: missing targets\n  tasks: []\n')).warning);
  assert.ok(inspectSuggestion(fenced('- hosts: all\n  tasks: [\n')).warning);
  assert.ok(inspectSuggestion(fenced(all) + '\n' + fenced(all)).warning);
  assert.ok(inspectSuggestion('```yaml\n' + all).warning);
  assert.deepEqual(inspectSuggestion('这是一个运行在所有选中主机上的剧本。'), {});
});

const master = { id: 'a', name: 'k8s-master', host: '192.168.1.4', port: 22 };
const node = { id: 'b', name: 'node', host: '192.0.2.11', port: 2222 };
const loopback = { id: 'c', name: 'wsl', host: '127.0.0.1', port: 22 };
const machines = [master, node, loopback];
const main = '- hosts: all\n  tasks: []\n';
const project = {
  name: 'QA',
  entry: 'main.yml',
  files: { 'main.yml': Buffer.from(main).toString('base64'), 'files/test.bin': 'AP8=' },
};

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ansible-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('draft history survives save and restart, and deleted turns stay out of compacted context', async (t) => {
  const root = temporary(t);
  const id = randomUUID();
  const dir = path.join(root, 'ansible', 'assistant');
  const chats = new PlayChats(dir);
  const first = message('user', 'discard-this', project.entry, 'one');
  const reply = message('assistant', 'x'.repeat(25000), project.entry, 'one');
  const recent = message('user', 'keep-this', project.entry, 'two');
  chats.append(id, chats.read(id), [first, reply, recent], { name: 'QA', entry: project.entry, source: main });
  const open = () => {
    const app = Fastify();
    registerAnsible(app, {}, root);
    return app;
  };
  let app = open();
  t.after(() => app.close());
  async function request(method, url, payload) {
    const response = await app.inject({
      method,
      url: '/api/ansible' + url,
      headers: { host: '127.0.0.1:3000', 'content-type': 'application/json' },
      payload,
    });
    assert.equal(response.statusCode, 200, response.body.slice(0, 200));
    return response.json();
  }
  assert.equal((await request('GET', '/assistant/drafts'))[0].id, id);
  const book = await request('POST', '/books', { ...project, draftId: id });
  assert.equal(book.id, id);
  await app.close();
  app = open();
  assert.deepEqual(await request('GET', '/assistant/drafts'), []);
  const url = '/assistant/' + id;
  const restored = await request('GET', url);
  assert.deepEqual(restored, { messages: [first, reply, recent] });
  const brief = JSON.stringify(historyContext(restored.messages));
  assert.ok(brief.includes('discard-this') && brief.length < 1000);
  await request('DELETE', url + '/' + first.id, {});
  const context = JSON.stringify(historyContext(new PlayChats(dir).read(id).messages));
  assert.ok(context.includes('keep-this') && !context.includes('discard-this'));
  assert.throws(() => chats.append(id, restored, [reply]), /对话已变更/);
  await request('DELETE', url + '/' + reply.id, {});
  assert.deepEqual((await request('GET', url)).messages, [recent]);
  await request('DELETE', '/books/' + id, {});
  assert.deepEqual((await request('GET', url)).messages, []);
});

test('deleting terminal jobs removes their snapshots and logs, never the saved project', async (t) => {
  const root = temporary(t);
  const library = new Library(path.join(root, 'books'));
  const book = library.save(project);
  const cleaned = [];
  const remote = {
    async stage() {},
    async launch() {},
    async sync() {
      return { done: { code: 0, ended: Date.now() }, progress: { node: { status: 'ok', summary: { ok: 1 } } } };
    },
    async clean(id) {
      cleaned.push(id);
    },
  };
  const dir = path.join(root, 'history');
  const jobs = new Jobs(dir, remote);
  t.after(() => jobs.close());
  const job = jobs.start(library.get(book.id), selectTargets([node.id], [node]), 'run');
  assert.throws(() => jobs.remove(job.id), /不能删除/);
  await wait(20);
  assert.equal(job.state, 'success');
  const folder = jobs.folder(job.id);
  fs.writeFileSync(path.join(folder, 'output.log'), 'test');
  fs.writeFileSync(path.join(folder, 'artifact-0'), 'test');
  jobs.remove(job.id);
  assert.equal(fs.existsSync(folder), false);
  assert.deepEqual(library.get(book.id).files, project.files);
  jobs.close();
  const reopened = new Jobs(dir, remote);
  t.after(() => reopened.close());
  await wait(10);
  assert.deepEqual(reopened.records, []);
  assert.deepEqual(cleaned, [job.id]);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('inventory scopes the controller and targets without copying credentials', () => {
  const selected = inventory({ targets: selectTargets(['a', 'b'], machines) }).all.children.targets.hosts;
  assert.deepEqual(Object.keys(selected), ['k8s-master', 'node']);
  assert.equal(selected['k8s-master'].ansible_connection, 'local');
  assert.equal(selected.node.ansible_user, 'ansiblesa');
  assert.equal(selected.node.ansible_port, 2222);
  assert.throws(() => selectTargets(['c'], machines));
  assert.throws(() => selectTargets(['a', 'a'], machines));
  assert.throws(() => selectTargets([], machines));
  assert.throws(() => selectTargets(['missing'], machines));
});

test('project assets round trip, stale saves, traversal and malformed YAML are rejected', (t) => {
  const library = new Library(temporary(t));
  const book = library.save(project);
  const original = library.get(book.id);
  assert.deepEqual(original.files, project.files);
  library.save({ ...original, name: 'renamed' });
  assert.throws(() => library.save(original));
  assert.throws(() => library.save({ ...project, files: { ...project.files, '../escape': '' } }));
  assert.throws(() =>
    library.save({ ...project, files: { 'main.yml': Buffer.from('foo: [').toString('base64') } }),
  );
  assert.equal(library.list().length, 1);
});

test('a disconnect never replays a dispatched job, and snapshots survive deletion', async (t) => {
  const base = temporary(t);
  const library = new Library(path.join(base, 'books'));
  const book = library.save(project);
  let launches = 0;
  let online = false;
  const remote = {
    async stage() {},
    async launch() {
      launches++;
    },
    async sync() {
      if (!online) throw Error('offline');
      return {
        done: { code: 2, ended: Date.now() },
        progress: {
          'k8s-master': { status: 'ok', summary: { ok: 1 } },
          node: { status: 'failed', failure: { task: 'QA' }, summary: { failures: 1 } },
        },
      };
    },
  };
  const dir = path.join(base, 'history');
  const first = new Jobs(dir, remote);
  const selected = selectTargets(['a', 'b'], machines);
  const record = first.start(library.get(book.id), selected, 'run');
  assert.throws(() => first.start(library.get(book.id), selected, 'run'));
  await wait(20);
  first.close();
  library.remove(book.id);
  online = true;
  const reopened = new Jobs(dir, remote);
  t.after(() => reopened.close());
  await wait(20);
  const result = reopened.get(record.id);
  assert.equal(launches, 1);
  assert.equal(result.state, 'partial');
  assert.deepEqual(reopened.snapshot(result).files, project.files);
});
