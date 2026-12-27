// Run with node --test server/test/file-transfer.test.mjs. Both sides are
// private temporary directories. Never touch the real Windows clipboard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const project = createRequire(new URL('../../package.json', import.meta.url));
const clipboard = project('./electron/file-clipboard.cjs');
const { request } = project('./electron/transfers.cjs');

test('queue: copy, conflicts, binary files, cancellation and tab isolation', async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-files-'));
  const local = path.join(scratch, 'local');
  const remote = path.join(scratch, 'remote');
  fs.mkdirSync(local);
  fs.mkdirSync(remote);
  const client = new EventEmitter();
  const resolve = file => path.join(remote, path.posix.basename(file));
  const originalClipboard = { ...clipboard };
  let selection;
  let startWrite;
  const firstWrite = new Promise(resolve => { startWrite = resolve; });
  Object.assign(clipboard, {
    read: async () => selection,
    release() {},
    copyLocal: async files => { selection = files; return files.length; },
    copyRemote: async (_, files) => { selection = files.map(item => item.file); return files.length; },
  });
  // Mirror the ssh2 callback API with ordinary streams to exercise the real
  // queue, temp-file commit, abort, and conflict handling on local fixtures.
  client.sftp = callback => {
    const channel = new EventEmitter();
    channel.end = () => channel.emit('close');
    channel.lstat = (file, cb) => fs.lstat(resolve(file), cb);
    channel.createWriteStream = (file, options) => {
      const stream = fs.createWriteStream(resolve(file), options);
      if (selection[0].endsWith('cancel.bin')) {
        stream.cork();
        stream.on('open', startWrite);
      }
      return stream;
    };
    channel.createReadStream = file => fs.createReadStream(resolve(file));
    channel.rename = channel.ext_openssh_rename = (a, b, cb) => fs.rename(resolve(a), resolve(b), cb);
    channel.unlink = (file, cb) => fs.unlink(resolve(file), cb);
    callback(null, channel);
  };
  const rpc = (action, params = {}) => request(client, action, params);
  const until = async (state) => {
    for (let tries = 0; tries < 150; tries++) {
      const last = (await rpc('jobs')).at(-1);
      if (last?.state === state) return last;
      if (last?.state === 'failed') throw Error(last.error);
      await sleep(20);
    }
    throw Error('expected ' + state);
  };
  t.after(() => {
    client.emit('close');
    Object.assign(clipboard, originalClipboard);
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  const name = '中文 test.bin';
  const data = randomBytes(512 * 1024 + 7);
  fs.writeFileSync(path.join(local, name), data);
  await rpc('list', { remote: false, path: local });
  await rpc('copy', { remote: false, path: local, names: [name] });
  await rpc('paste', { remote: true, path: '/' });
  await until('done');
  assert.deepEqual(fs.readFileSync(path.join(remote, name)), data);
  await rpc('copy', { remote: true, path: '/', names: [name] });
  await rpc('paste', { remote: false, path: local });
  const conflict = await until('conflict');
  assert.equal(await rpc('close'), false);
  await rpc('control', { id: conflict.id, op: 'rename' });
  const duplicate = await until('done');
  assert.notEqual(duplicate.name, name);
  assert.deepEqual(fs.readFileSync(path.join(local, duplicate.name)), data);
  await assert.rejects(rpc('copy', { remote: true, path: '/', names: ['../other'] }));
  assert.deepEqual(await request(new EventEmitter(), 'jobs'), []);

  selection = [path.join(local, 'cancel.bin')];
  fs.writeFileSync(selection[0], data);
  await rpc('paste', { remote: true, path: '/' });
  await firstWrite;
  const running = await until('running');
  await rpc('control', { id: running.id, op: 'cancel' });
  await until('cancelled');
  for (let tries = 0; tries < 100 && fs.readdirSync(remote).length !== 1; tries++) await sleep(20);
  assert.deepEqual(fs.readdirSync(remote), [name]);
  assert.equal(await rpc('close'), true);
  assert.equal(client.listenerCount('close'), 0);
});

test('Windows virtual file descriptors and delayed IStream reads', { skip: process.platform !== 'win32' }, t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-ole-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const compiler = path.join(process.env.WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const source = fileURLToPath(new URL('../../electron/FileClipboard.cs', import.meta.url));
  const exe = path.join(scratch, 'file-test.exe');
  const built = spawnSync(compiler, ['/nologo', '/codepage:65001', '/target:exe', '/out:' + exe, source],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(built.status, 0, built.error?.message || built.stdout);
  const name = Buffer.from('测试文件.txt').toString('base64');
  const cache = path.join(scratch, 'drop');
  const result = spawnSync(exe, ['test', cache], {
    input: ['2', name + ' 4', 'Yi50eHQ= 0', 'YWJjZA==', 'YWJjZA==', ''].join('\n'),
    encoding: 'utf8', windowsHide: true, timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
    'read 0 0 4', 'YWJjZA==', 'read 0 0 4', 'cache ' + Buffer.from(cache).toString('base64'),
  ]);
  assert.equal(fs.readFileSync(path.join(cache, '测试文件.txt'), 'utf8'), 'abcd');
  assert.equal(fs.statSync(path.join(cache, 'b.txt')).size, 0);
});
