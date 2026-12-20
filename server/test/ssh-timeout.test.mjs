import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import ssh2 from 'ssh2';
import Fastify from 'fastify';
import { registerMachineRoutes } from '../dist/routes/machines.js';
import { SshManager, SSH_OPERATION_TIMEOUT_MS } from '../dist/ssh/manager.js';
import { setTimeout as delay } from 'node:timers/promises';

assert.equal(SSH_OPERATION_TIMEOUT_MS, 300000);
const { privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const clients = new Set();
let connections = 0;
let authentications = 0;
let rejectAuth = false;
let notifyExec;
const server = new ssh2.Server({ hostKeys: [privateKey] }, (client) => {
  connections++;
  clients.add(client);
  client.on('error', () => undefined);
  client.on('close', () => clients.delete(client));
  client.on('authentication', (ctx) => {
    if (!rejectAuth && ctx.method === 'password' && ctx.username === 'test' && ctx.password === 'test') {
      authentications++;
      ctx.accept();
    } else ctx.reject(['password']);
  });
  client.on('ready', () => {
    client.on('session', (accept) => {
      const session = accept();
      session.on('exec', (acceptExec, _reject, info) => {
        const stream = acceptExec();
        stream.on('error', () => undefined);
        if (info.command.includes('AI-SPLIT')) {
          stream.write('ID=ubuntu\nPRETTY_NAME="Ubuntu Test"\n---AI-SPLIT---\nLinux mock\n');
          stream.exit(0); stream.end();
          return;
        }
        stream.write('partial');
        if (info.command === 'hang') {
          notifyExec?.();
          return;
        }
        const timer = setTimeout(() => {
          stream.write(' done'); stream.exit(0); stream.end();
        }, info.command === 'slow' ? 220 : 10);
        stream.once('close', () => clearTimeout(timer));
      });
      session.on('sftp', (acceptSftp) => {
        const sftp = acceptSftp();
        sftp.on('error', () => undefined);
        // Intentionally never reply to the OPEN request.
        sftp.on('OPEN', () => {});
      });
    });
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const now = new Date().toISOString();
const machine = { id:'test', name:'local', host:'127.0.0.1', port:server.address().port, osFamily:'unknown', createdAt:now, updatedAt:now };
const credential = { id:'credential', name:'test', username:'test', authType:'password', createdAt:now, updatedAt:now };
const manager = new SshManager({ idleMs: 80 });
const run = (command, timeoutMs = 3000, signal) => manager.run(machine, 'ro', credential, 'test', command, timeoutMs, signal);
try {
  assert.equal((await run('slow')).code, 0, 'active command survives idle threshold');
  const before = connections;
  assert.equal((await run('fast')).code, 0);
  assert.equal(connections, before, 'idle connection reused');
  await delay(200);
  assert.equal((await run('fast')).code, 0);
  assert.ok(connections > before, 'truly idle connection recycled');

  const timedOut = await run('hang', 400);
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.code, null);
  assert.match(timedOut.stdout, /partial/);
  assert.equal((await run('fast')).code, 0, 'next command reconnects after timeout');

  await assert.rejects(manager.readFile(machine, 'ro', credential, 'test', '/mock', 20000, undefined, 400), /超时/);
  assert.equal((await run('fast')).code, 0);
  await assert.rejects(manager.writeFile(machine, 'ro', credential, 'test', '/mock', 'test', undefined, 400), /超时/);
  assert.equal((await run('fast')).code, 0);

  const controller = new AbortController();
  const started = new Promise((resolve) => { notifyExec = resolve; });
  const cancelled = run('hang', 3000, controller.signal);
  await started;
  // A second operation on the same machine must not share the hung channel.
  const concurrent = run('slow');
  controller.abort(new Error('manual stop'));
  await assert.rejects(cancelled, /manual stop/);
  assert.equal((await concurrent).code, 0);
  assert.equal((await run('fast')).code, 0);
  console.log('OK: real loopback SSH timeout, idle lease, SFTP timeout, cancellation and independent concurrent operation');

  // The machine test route must perform a new authentication on every click,
  // while keeping existing task connections available.
  const probeManager = new SshManager({ idleMs: 30_000 });
  const probeApp = Fastify();
  const testMachine = { ...machine, id: 'probe-target', credentialRoId: credential.id };
  await registerMachineRoutes(probeApp, {
    ssh: probeManager,
    store: { data: { machines: [testMachine], credentials: [credential] }, save() {} },
    secrets: { get: () => 'test' },
  });
  const taskRun = (command) => probeManager.run(testMachine, 'ro', credential, 'test', command, 3000);
  const testConnection = () => probeApp.inject({
    method: 'POST', url: '/api/machines/probe-target/test', payload: { mode: 'ro' },
  });
  try {
    assert.equal((await taskRun('fast')).code, 0);
    const beforeProbes = connections;
    const beforeAuth = authentications;
    const firstProbe = await testConnection();
    assert.equal(firstProbe.statusCode, 200, firstProbe.body);
    assert.equal(firstProbe.json().osPretty, 'Ubuntu Test');
    assert.equal((await testConnection()).statusCode, 200);
    assert.equal(connections, beforeProbes + 2, 'every retest opens a fresh connection');
    assert.equal(authentications, beforeAuth + 2, 'every retest authenticates');
    assert.equal((await taskRun('fast')).code, 0);
    assert.equal(connections, beforeProbes + 2, 'the ordinary connection was not closed by the retest');

    rejectAuth = true;
    const denied = await testConnection();
    assert.equal(denied.statusCode, 400, 'a new test detects revoked login access even if a pooled session still works');
    assert.equal(connections, beforeProbes + 3);
    assert.equal((await taskRun('fast')).code, 0);
    assert.equal(connections, beforeProbes + 3);
    rejectAuth = false;

    const active = taskRun('slow');
    const probe = await testConnection();
    assert.equal(probe.statusCode, 200);
    assert.equal((await active).code, 0, 'a dedicated connection does not interrupt active task execution');
    assert.equal(connections, beforeProbes + 4);
    for (let i = 0; i < 20 && clients.size > 1; i++) await delay(50);
    assert.equal(clients.size, 1, 'all dedicated test connections were released');
    console.log('OK: each machine retest reauthenticates, detects denied credentials, releases its connection and preserves active tasks');
  } finally {
    rejectAuth = false;
    probeManager.closeAll();
    await probeApp.close();
  }
} finally {
  manager.closeAll();
  for (const client of clients) client.end();
  await new Promise((resolve) => server.close(resolve));
}
