import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { cpuSampler, memoryUsage } from '../dist/agent/measurements.js';
import Fastify from 'fastify';
import { registerMachineRoutes } from '../dist/routes/machines.js';
import { registerChatRoutes, registerTerminalChats } from '../dist/routes/chat.js';
import { conversationHistory, prepareHistory } from '../dist/agent/memory.js';

{
  assert.match(memoryUsage('  total used free\nMem: 4096 1024 512 0 2560 3072\nSwap: 0 0 0'), /25\.0%/);
  assert.equal(memoryUsage('Mem: 0 0 0'), '');
  assert.equal(memoryUsage('Mem: 40 55 12'), '');
  const sample = cpuSampler();
  const first = 'cpu 1000 0 500 8500 0 0 0 0 50 0';
  const second = 'cpu 1030 0 510 8650 10 0 0 0 60 0';
  assert.match(sample('a', first), /待第二次/);
  assert.match(sample('b', second), /待第二次/);
  assert.match(sample('a', second), /20\.0%/);
  assert.match(sample('a', second), /未知/);
  assert.match(sample('b', first), /未知/);
  assert.equal(sample('a', 'invalid'), '');
}

// A memory checkpoint can fall in the middle of a large command result.
{
  const original = { id: 'past', status: 'done', mode: 'ro', events: [{
    type: 'tool', id: 'large-output', tool: 'ssh_run', command: 'df -h',
    target: { machineId: 'old-host' }, output: 'x'.repeat(8000) + 'last block',
    at: '2026-01-01T00:00:00Z', exitCode: 0, approved: null,
  }] };
  const entries = conversationHistory([], [original]);
  const session = { id: 's', memory: { throughId: 'command:large-output#0', summary: 'summary' } };
  const recent = prepareHistory(session, entries).messages;
  assert.deepEqual(recent.map(m => m.role), ['user', 'assistant', 'tool']);
  assert.equal(recent[1].tool_calls[0].id, recent[2].tool_call_id);
  assert.match(recent[2].content, /last block/);
  assert.ok(!recent[2].content.includes('x'.repeat(100)));
  const fallback = prepareHistory(session, entries, false).messages;
  assert.ok(fallback.every(m => !m.tool_calls && m.role !== 'tool'));
  assert.match(fallback.at(-1).content, /last block/);
}


// Run the real chat loop against a local streaming model and an in-memory SSH stub.
const prompts = [];
const executions = [];
let plan;
let schemas;
let summaryCalls = 0;
let summaryFailures = 0;
let failSummary = false;
let summaryGate;
const summaryInputs = [];
let loopRequests = 0;
let simulateLoop = false;
let scripted = null;
let simulateTimeout = false;
const tool = (machineId, name = 'ssh_run', args = { command: 'uptime' }) => ({
  name, arguments: JSON.stringify({ machineId, ...args }),
});
const model = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const { messages, tools } = JSON.parse(body);
  if (messages[0].content.includes('维护运维会话记忆')) {
    summaryCalls++;
    summaryInputs.push(JSON.parse(messages[1].content));
    if (summaryGate) await summaryGate;
    if (res.destroyed) return;
    if (failSummary) {
      summaryFailures++;
      res.writeHead(500).end('mock summarization failed');
    } else {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '早期记忆：保留了用户的运维要求和主机信息' } }] }) + '\n\ndata: [DONE]\n\n');
    }
    return;
  }
  if (tools) schemas = tools;
  prompts.push(messages);
  const delta = scripted ? scripted.shift() ?? { content: 'unexpected extra step' } : simulateLoop
    ? tools && ++loopRequests <= 6
      ? { tool_calls: plan.map((fn, index) => ({ index, id: 'loop' + index, type: 'function', function: fn })) }
      : { content: 'loop stopped' }
    : simulateTimeout && messages.at(-1).role === 'tool' && messages.at(-1).content.includes('timeout: true')
      ? { tool_calls: [{ index: 0, id: 'after-timeout', type: 'function', function: tool(undefined, 'ssh_run', { command: 'date' }) }] }
    : messages.at(-1).role === 'tool'
    ? { content: 'test answer' }
    : { tool_calls: (plan ?? [tool(undefined)]).map((fn, index) => ({ index, id: 'mock' + index, type: 'function', function: fn })) };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\ndata: [DONE]\n\n');
});
await new Promise((resolve) => model.listen(0, '127.0.0.1', resolve));
const app = Fastify();
const db = {
  machines: [], credentials: [{ id: 'ro', username: 'test' }],
  providers: [{ id: 'mock', model: 'mock', kind: 'custom', supportsTools: true,
    baseUrl: 'http://127.0.0.1:' + model.address().port }],
  sessions: [], messages: [], turns: [], issues: [], runs: [], toolCalls: [],
};
const ctx = {
  store: { data: db, save() {} },
  secrets: { get: (key) => 'secret-' + key },
  ssh: {
    run: async (m, mode, cred, secret, command, timeout, signal) => {
      assert.ok(signal instanceof AbortSignal);
      assert.equal(timeout, 300000);
      if (simulateTimeout && command === 'uptime') {
        return { code: null, stdout: 'partial result', stderr: '', durationMs: 300000, timedOut: true };
      }
      executions.push(['run', m.id, mode, cred.username, secret]);
      if (scripted) {
        const stdout = command === 'df -h' ? 'Filesystem Size Used Avail Use% Mounted on\n/dev/test 100G 20G 80G 20% /'
          : command.startsWith('kubectl get ') ? 'NAMESPACE NAME DATA\ndefault demo ok'
          : command === 'free -m' ? 'Mem: 4096 1024 3072 0 0 3072' : 'mock result';
        return { code: 0, stdout, stderr: '', durationMs: 1 };
      }
      return { code: 0, stdout: 'mock uptime', stderr: '', durationMs: executions.length };
    },
    readFile: async (m, mode, cred) => {
      executions.push(['read', m.id, mode, cred.username]);
      return 'OK';
    },
    writeFile: async (m, mode, cred) => { executions.push(['write', m.id, mode, cred.username]); },
    close() {},
  },
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, message) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await wait(15);
  }
  assert.fail(message);
}

async function request(method, url, payload, status = 200) {
  const response = await app.inject({ method, url, payload });
  assert.equal(response.statusCode, status, response.body);
  if (url === '/api/chat' && status === 200) {
    assert.match(response.body, /event: final/);
    const frames = response.body.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    const meta = frames.find(frame => frame.type === 'meta');
    const done = frames.find(frame => frame.type === 'done');
    const saved = db.turns.find(turn => turn.id === meta.runId);
    assert.ok(saved.startedAt && saved.endedAt);
    assert.equal(meta.startedAt, saved.startedAt);
    assert.equal(done.endedAt, saved.endedAt);
    return meta.sessionId;
  }
  return response.json();
}

try {
  const connections = new Map();
  registerTerminalChats(app, ctx, connections);
  await registerMachineRoutes(app, ctx);
  await registerChatRoutes(app, ctx);
  const machine = { name: 'node', host: 'test.invalid', credentialRoId: 'ro' };
  const a = await request('POST', '/api/machines', {
    ...machine, notes: 'private-note', tags: [' Master ', '', 'Master', '生产环境'],
  });
  const b = await request('POST', '/api/machines', { ...machine, name: 'other', tags: ['other-tag'] });
  assert.deepEqual(a.tags, ['Master', '生产环境']);
  await request('PUT', '/api/machines/' + a.id, { tags: [1] }, 400);
  const send = { machineId: a.id, mode: 'ro', message: 'first-topic' };
  const first = await request('POST', '/api/chat', send);
  assert.match(prompts[0][0].content, /Master/);
  assert.doesNotMatch(prompts[0][0].content, /private-note|other-tag/);
  await request('PUT', '/api/machines/' + a.id, { tags: ['worker'] });
  const second = await request('POST', '/api/chat', {
    ...send, message: 'second-topic', contextTurnIds: [db.turns[0].id],
  });
  assert.notEqual(first, second);
  assert.doesNotMatch(JSON.stringify(prompts.at(-1)), /first-topic|Master/);
  assert.match(prompts.at(-1)[0].content, /worker/);
  const path = '/api/sessions/' + first;
  await request('PATCH', path, { title: '  ' }, 400);
  await request('PATCH', path, { title: 'renamed' });
  await request('POST', '/api/chat', { ...send, sessionId: first, machineId: b.id }, 409);
  assert.equal(await request('POST', '/api/chat', { ...send, sessionId: first, message: 'continue' }), first);
  assert.match(JSON.stringify(prompts.at(-1)), /first-topic/);
  const replay = prompts.at(-1);
  const resultIndex = replay.findIndex(m => m.role === 'tool' && m.content.includes('mock '));
  assert.ok(resultIndex > 0);
  const call = replay[resultIndex - 1].tool_calls[0];
  assert.equal(call.id, replay[resultIndex].tool_call_id);
  assert.equal(call.function.name, 'ssh_run');
  assert.equal(JSON.parse(call.function.arguments).machineId, a.id);
  assert.ok(!replay.some(m => m.role === 'assistant' && m.content?.includes('【历史记录 command:')));
  assert.doesNotMatch(JSON.stringify(prompts.at(-1)), /second-topic/);
  const detail = await request('GET', path);
  assert.equal(detail.session.title, 'renamed');
  assert.equal(detail.turns.length, 2);
  assert.ok(detail.turns[0].events.some((e) => e.type === 'tool' && e.output.includes('mock uptime')));
  assert.equal(detail.turns[0].events.at(-1).content, 'test answer');
  assert.equal((await request('GET', '/api/sessions'))[0].id, first);

  await request('DELETE', '/api/machines/' + a.id);
  await request('POST', '/api/chat', { ...send, sessionId: first }, 400);
  assert.equal((await request('GET', path)).turns.length, 2);
  const auditCount = db.toolCalls.length;
  await request('DELETE', path);
  await request('GET', path, undefined, 404);
  await request('POST', '/api/chat', { ...send, sessionId: first, machineId: b.id }, 404);
  assert.equal(db.toolCalls.length, auditCount);
  assert.equal(db.sessions.length, 1);
  assert.equal(db.turns.length, 1);
  assert.equal(db.messages.length, 2);
  assert.equal(db.messages[0].sessionId, second);
  db.credentials.push({ id: 'b-ro', username: 'reader-b' }, { id: 'a-rw', username: 'editor-a' },
    { id: 'b-rw', username: 'editor-b' });
  const c = await request('POST', '/api/machines', { ...machine, host: 'a.invalid', credentialRwId: 'a-rw' });
  await request('PUT', '/api/machines/' + b.id, { credentialRoId: 'b-ro' });
  const multi = { machineIds: [c.id, b.id], mode: 'ro', message: 'compare' };
  await request('POST', '/api/chat', { ...multi, mode: 'rw' }, 400);
  await request('POST', '/api/chat', { ...multi, machineIds: [b.id, b.id] }, 400);
  await request('PUT', '/api/machines/' + b.id, { credentialRwId: 'b-rw' });
  executions.length = 0;
  plan = [tool(b.id), tool(c.id), tool(b.id, 'read_file', { path: '/tmp/test' }),
    tool(c.id, 'write_file', { path: '/tmp/test', content: 'no' }), tool(undefined), tool(a.id)];
  const id = await request('POST', '/api/chat', multi);
  const sessionPath = '/api/sessions/' + id;
  const scope = sessionPath + '/machines';
  const history = await request('GET', sessionPath);
  assert.deepEqual(history.session.machineIds, multi.machineIds);
  assert.deepEqual(history.turns[0].targets.map((t) => t.account), ['test', 'reader-b']);
  assert.equal(history.turns[0].events[1].target.machineId, b.id);
  assert.ok(db.toolCalls.slice(-3).every((t) => t.approved === false));
  assert.deepEqual(executions, [
    ['run', b.id, 'ro', 'reader-b', 'secret-cred:b-ro'],
    ['run', c.id, 'ro', 'test', 'secret-cred:ro'],
    ['read', b.id, 'ro', 'reader-b'],
  ]);
  assert.ok(schemas.filter((s) => s.function.name !== 'lookup_history').every((s) => s.function.parameters.required.includes('machineId')));
  assert.ok(schemas.some((s) => s.function.name === 'lookup_history'));
  assert.deepEqual(schemas[0].function.parameters.properties.machineId.enum, multi.machineIds);
  assert.doesNotMatch(JSON.stringify([prompts, db]), /secret-cred:/);
  assert.ok(prompts.at(-1)[0].content.includes(c.id) && prompts.at(-1)[0].content.includes(b.id));

  // A real SSE client approves only the operation shown for the second host.
  const base = await app.listen({ port: 0, host: '127.0.0.1' });
  const write = (target) => tool(target, 'write_file', { path: '/tmp/demo', content: 'mock' });
  plan = [write(c.id), write(b.id)];
  executions.length = 0;
  const rw = { ...multi, mode: 'rw', sessionId: id };
  const stream = await fetch(base + '/api/chat', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(rw), signal: AbortSignal.timeout(12000) });
  let buffer = '';
  const approvedTargets = [];
  const decoder = new TextDecoder();
  for await (const chunk of stream.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const frames = buffer.split('\n\n');
    buffer = frames.pop();
    for (const frame of frames) {
      if (!frame.startsWith('event: approval_required')) continue;
      const approval = JSON.parse(frame.split('data: ')[1]);
      const target = approval.target;
      approvedTargets.push(target.machineId);
      await request('PUT', scope, { machineIds: [b.id] }, 409);
      await request('POST', '/api/approvals/' + approval.id, { approved: target.machineId === b.id });
      await request('POST', '/api/approvals/' + approval.id, { approved: true }, 404);
    }
  }
  assert.deepEqual(approvedTargets, multi.machineIds);
  assert.deepEqual(executions.map((e) => e.slice(0, 4)), [
    ['run', b.id, 'rw', 'editor-b'], ['write', b.id, 'rw', 'editor-b'],
  ]);
  assert.equal(db.toolCalls.at(-1).target.host, b.host);
  await request('PUT', scope, { machineIds: [a.id] }, 400);
  await request('PUT', scope, { machineIds: [c.id] });
  await request('POST', '/api/chat', rw, 409);
  executions.length = 0;
  plan = [write(b.id), write(undefined), write(c.id)];
  await request('POST', '/api/chat', { ...rw, machineIds: [c.id], permission: 'full' });
  assert.deepEqual(executions.map((e) => e.slice(0, 4)), [
    ['run', c.id, 'rw', 'editor-a'], ['write', c.id, 'rw', 'editor-a'],
  ]);
  assert.ok(!prompts.at(-1)[0].content.includes(b.id));
  assert.equal((await request('GET', sessionPath)).turns[0].targets.length, 2);
  await request('PUT', scope, { machineIds: [] });
  await request('POST', '/api/chat', { ...rw, machineIds: [] }, 400);
  await request('PUT', scope, { machineIds: multi.machineIds });
  assert.deepEqual((await request('GET', sessionPath)).session.machineIds, multi.machineIds);
  // More than twelve messages must remain available in a short conversation.
  const short = { machineId: c.id, mode: 'ro', message: 'oldest-user-detail-9341' };
  plan = [];
  const shortId = await request('POST', '/api/chat', short);
  for (let i = 0; i < 7; i++) {
    await request('POST', '/api/chat', { ...short, sessionId: shortId, message: 'follow-up-' + i });
  }
  assert.match(JSON.stringify(prompts.at(-1)), /oldest-user-detail-9341/);
  assert.equal(summaryCalls, 0);

  // Add long saved messages to exercise compaction without generating large mock responses.
  for (let i = 0; i < 9; i++) {
    db.messages.push({
      id: 'long-' + i, sessionId: shortId, mode: 'ro', role: i % 2 ? 'assistant' : 'user',
      createdAt: new Date(Date.now() - 100 + i).toISOString(),
      content: 'large-record-' + i + ' ' + 'a'.repeat(5000),
    });
  }
  const shortSession = db.sessions.find((s) => s.id === shortId);
  const historyRequest = { ...short, sessionId: shortId, message: 'retrieve old record' };
  plan = [
    tool(undefined, 'lookup_history', { query: 'oldest-user-detail-9341', kind: 'message' }),
    tool(undefined, 'lookup_history', { id: 'message:long-0', offset: 0 }),
    tool(undefined, 'lookup_history', { query: 'second-topic' }),
  ];
  executions.length = 0;
  failSummary = true;
  await request('POST', '/api/chat', historyRequest);
  await waitFor(() => summaryFailures > 0, 'background summary failure was not recorded');
  assert.equal(shortSession.memory, undefined);
  assert.match(JSON.stringify(prompts.at(-1)), /部分旧记录尚未压缩/);
  assert.equal(executions.length, 0);

  // A delayed background request must never hold up a foreground response.
  failSummary = false;
  let releaseSummary;
  summaryGate = new Promise((resolve) => { releaseSummary = resolve; });
  try {
    const callsBefore = summaryCalls;
    await Promise.race([
      request('POST', '/api/chat', historyRequest),
      wait(2000).then(() => assert.fail('foreground turn waited for a background summary')),
    ]);
    await waitFor(() => summaryCalls > callsBefore, 'background compaction did not start');
    assert.equal(shortSession.memory, undefined);
    assert.match(JSON.stringify(prompts.at(-1)), /部分旧记录尚未压缩/);

    const callsWhileHeld = summaryCalls;
    await request('GET', '/api/sessions/' + shortId);
    await request('GET', '/api/sessions/' + shortId);
    await wait(40);
    assert.equal(summaryCalls, callsWhileHeld, 'opening the session started duplicate jobs');

    await Promise.race([
      request('POST', '/api/chat', historyRequest),
      wait(2000).then(() => assert.fail('next turn waited for a pending summary')),
    ]);
    await waitFor(() => summaryCalls > callsWhileHeld, 'summary did not resume after the next turn');
    assert.equal(summaryCalls, callsWhileHeld + 1);
    assert.equal(shortSession.memory, undefined);
  } finally {
    summaryGate = undefined;
    releaseSummary();
  }

  await waitFor(() => shortSession.memory?.summary.includes('早期记忆'), 'summary was not saved');
  await wait(80);
  assert.ok(summaryCalls > 1);
  const savedSummaryCalls = summaryCalls;
  const savedCursor = shortSession.memory.throughId;
  const savedSummary = shortSession.memory.summary;
  await request('POST', '/api/chat', historyRequest);
  assert.match(JSON.stringify(prompts.at(-1)), /早期记忆/);
  const lookupResults = prompts.at(-1).filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content));
  assert.ok(lookupResults[0].records.some((record) => record.snippet.includes('oldest-user-detail-9341')));
  assert.match(lookupResults[1].text, /large-record-0/);
  assert.equal(lookupResults[2].total, 0);
  await wait(40);
  assert.equal(summaryCalls, savedSummaryCalls);
  assert.equal(shortSession.memory.throughId, savedCursor);
  assert.ok(db.messages.some((m) => m.id === 'long-0'));

  // New long content should merge with the saved checkpoint rather than resummarizing old records.
  plan = [];
  await request('POST', '/api/chat', { ...short, sessionId: shortId, message: 'new-long-content-' + 'b'.repeat(42000) });
  await waitFor(() => shortSession.memory.throughId !== savedCursor, 'incremental checkpoint was not saved');
  assert.equal(summaryInputs[savedSummaryCalls].previous, savedSummary);
  assert.ok(summaryInputs[savedSummaryCalls].records.every((record) => !record.content.includes('message:long-0')));
  assert.ok(db.messages.some((m) => m.id === 'long-0'));

  // Reopening a saved session can resume an unfinished job, and deletion stops that job.
  await wait(80);
  const lastMemory = shortSession.memory;
  db.messages.push({
    id: 'uncompacted-later', sessionId: shortId, mode: 'ro', role: 'user',
    createdAt: new Date().toISOString(), content: 'c'.repeat(42000),
  });
  const callsBeforeDelete = summaryCalls;
  let releaseDeletedSummary;
  summaryGate = new Promise((resolve) => { releaseDeletedSummary = resolve; });
  try {
    await request('GET', '/api/sessions/' + shortId);
    await waitFor(() => summaryCalls > callsBeforeDelete, 'saved conversation did not resume compaction');
    await request('DELETE', '/api/sessions/' + shortId);
  } finally {
    summaryGate = undefined;
    releaseDeletedSummary();
  }
  await wait(40);
  assert.equal(shortSession.memory, lastMemory);
  assert.ok(!db.sessions.includes(shortSession));

  // Retrieve a saved command from a machine that is no longer in the selection.
  const removedCommand = history.turns[0].events.find((event) => event.type === 'tool' && event.target?.machineId === b.id);
  await request('PUT', scope, { machineIds: [c.id] });
  plan = [tool(undefined, 'lookup_history', { id: 'command:' + removedCommand.id })];
  await request('POST', '/api/chat', { ...multi, machineIds: [c.id], sessionId: id, message: 'read previous result' });
  const oldCommand = JSON.parse(prompts.at(-1).findLast((m) => m.role === 'tool').content);
  assert.match(oldCommand.text, /mock uptime/);
  assert.ok(oldCommand.text.includes(b.id));
  assert.equal(executions.length, 0);
  // Reproduce an L2 fully-approved operation with stable output and varying durations.
  simulateLoop = true;
  loopRequests = 0;
  executions.length = 0;
  plan = [tool(c.id, 'ssh_run', { command: 'sudo systemctl restart example' })];
  const loopSession = await request('POST', '/api/chat', { machineIds: [c.id], mode: 'rw', permission: 'full', message: 'detect command loop' });
  assert.equal(executions.length, 2);
  const loopTurns = (await request('GET', '/api/sessions/' + loopSession)).turns;
  assert.equal(loopTurns[0].status, 'done');
  const loopTools = loopTurns[0].events.filter((event) => event.type === 'tool');
  assert.equal(loopTools.length, 2);
  assert.ok(loopTools.every((event) => event.approved === true && event.risk === 'L2'));
  assert.match(JSON.stringify(prompts.at(-1)), /没有获得新的信息/);

  // Repeated calls in the same model batch must not keep running after detection.
  loopRequests = 0;
  executions.length = 0;
  plan = Array.from({ length: 5 }, () => tool(c.id, 'ssh_run', { command: 'uptime' }));
  await request('POST', '/api/chat', { machineIds: [c.id], mode: 'ro', message: 'batch loop' });
  assert.equal(executions.length, 2);

  // Denied calls are also subject to loop detection, without connecting to SSH.
  loopRequests = 0;
  executions.length = 0;
  plan = [tool(c.id, 'ssh_run', { command: 'sudo reboot' })];
  await request('POST', '/api/chat', { machineIds: [c.id], mode: 'ro', message: 'denied loop' });
  assert.equal(executions.length, 0);
  assert.equal(loopRequests, 2);
  simulateLoop = false;
  // Text that looks like a call must never be executed. Request one structured correction.
  const live = { machineId: c.id, mode: 'ro', message: '查询当前机器的文件系统使用情况' };
  const promise = { content: '请稍候，我将执行此命令。\n\x60\x60\x60bash\nshutdown now\n\x60\x60\x60' };
  const batch = (...commands) => ({
    tool_calls: commands.map((command, index) => ({
      index, id: 'test-' + index, type: 'function', function: tool(c.id, 'ssh_run', { command }),
    })),
  });
  const perform = async (payload, sequence) => {
    executions.length = 0;
    const start = prompts.length;
    scripted = sequence;
    let id;
    try {
      id = await request('POST', '/api/chat', payload);
    } finally {
      scripted = null;
    }
    const round = (await request('GET', '/api/sessions/' + id)).turns.at(-1);
    return { round, steps: prompts.length - start, answer: round.events.at(-1).content };
  };
  const recoveredQuery = await perform(live, [promise, batch('df -h'), { content: '20%' }]);
  assert.equal(recoveredQuery.steps, 3);
  assert.equal(recoveredQuery.answer, '20%');
  assert.equal(recoveredQuery.round.missing, undefined);
  assert.deepEqual(recoveredQuery.round.events.filter(e => e.type === 'tool').map(e => e.command), ['df -h']);
  assert.equal(executions.length, 1);

  const three = { machineIds: [b.id, c.id], mode: 'ro', message: '查一下两台机器的磁盘使用情况' };
  const checkBoth = await perform(three, [
    batch('df -h'), promise,
    { tool_calls: [{ index: 0, id: 'other-disk', type: 'function', function: tool(b.id, 'ssh_run', { command: 'df -h' }) }] },
    { content: '两台数据都已取得。' },
  ]);
  assert.equal(checkBoth.round.missing, undefined);
  assert.deepEqual(executions.map(x => x[1]), [c.id, b.id]);
  const sameAgain = await perform(three, [batch('df -h'), promise, batch('df -h'), promise]);
  assert.deepEqual(executions.map(x => x[1]), [c.id]);
  assert.equal(sameAgain.round.missing.length, 1);

  const silent = await perform(live, [promise, { content: '使用率 93%，正在执行。' }]);
  assert.equal(silent.steps, 2);
  assert.equal(executions.length, 0);
  assert.equal(silent.round.missing.length, 1);
  assert.doesNotMatch(silent.answer, /shutdown|93%|请稍候/);
  const partial = await perform({ ...live, message: '检查当前 CPU 和内存' },
    [batch('free -m'), promise, promise]);
  assert.match(partial.round.missing[0], /CPU/);
  assert.doesNotMatch(partial.round.missing[0], /内存/);
  assert.equal(partial.steps, 3);
  assert.equal(executions.length, 1);
  const blocked = await perform(live, [promise, batch('sudo reboot'), { content: 'stop' }]);
  assert.equal(executions.length, 0);
  assert.equal(blocked.round.events.find(e => e.type === 'tool').approved, false);
  const outside = await perform(live, [promise, batch('uptime'), { content: 'not requested' }]);
  assert.equal(outside.round.events.find(e => e.type === 'tool').approved, false);
  assert.equal(executions.length, 0);
  const cluster = await perform({ ...live, message: 'K 八 S 的各个服务都正常吗？' }, [
    promise, batch('kubectl get svc -A', 'kubectl get pods -A', 'kubectl get endpoints -A'), { content: '检查完成' },
  ]);
  assert.equal(cluster.steps, 3);
  assert.equal(cluster.round.missing, undefined);
  assert.equal(executions.length, 3);
  const missingEndpoint = await perform({ ...live, message: 'K8s 的各个服务都正常吗？' }, [
    batch('kubectl get pods -A', 'kubectl get svc -A'), promise, promise,
  ]);
  assert.equal(missingEndpoint.steps, 3);
  assert.match(missingEndpoint.round.missing[0], /后端/);
  assert.equal(executions.length, 2);
  const priorReply = { id: 'reply', role: 'assistant', content: '之前的回复', createdAt: new Date().toISOString() };
  assert.deepEqual(prepareHistory({ id: 'x' }, conversationHistory([priorReply], [])).messages,
    [{ role: 'assistant', content: priorReply.content }]);
  for (const message of ['怎么查询当前机器的磁盘使用情况？', '只给命令，不要执行，检查 CPU 和内存', '查询历史磁盘使用情况']) {
    assert.equal((await perform({ ...live, message }, [promise])).steps, 1);
  }
  assert.equal((await perform({ ...live, mode: 'rw' }, [promise])).steps, 1);
  assert.equal((await perform({ machineIds: [b.id, c.id], mode: 'ro', message: '查一下磁盘使用情况' }, [promise])).steps, 1);
  assert.equal(executions.length, 0);
  console.log('OK: one read-only reminder, real coverage, blocked calls, no ambiguous or write retries');

  // A single manual run combines three recognized read queries and one write.
  executions.length = 0;
  plan = [
    tool(c.id, 'ssh_run', { command: 'sudo kubectl get pods -n dify' }),
    tool(c.id, 'ssh_run', { command: 'sudo /usr/local/bin/helm template example /root/chart -n dify' }),
    tool(c.id, 'ssh_run', { command: 'sudo ls /root && sudo cat /root/values.yaml | head -20' }),
    tool(c.id, 'ssh_run', { command: 'sudo systemctl restart example' }),
  ];
  const manualStream = await fetch(base + '/api/chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ machineIds: [c.id], mode: 'rw', message: 'manual approval classification' }),
    signal: AbortSignal.timeout(12000),
  });
  let manualBuffer = '';
  const manualApprovals = [];
  const manualDecoder = new TextDecoder();
  for await (const chunk of manualStream.body) {
    manualBuffer += manualDecoder.decode(chunk, { stream: true });
    const frames = manualBuffer.split('\n\n');
    manualBuffer = frames.pop();
    for (const frame of frames) {
      if (!frame.startsWith('event: approval_required')) continue;
      const approval = JSON.parse(frame.split('data: ')[1]);
      manualApprovals.push(approval.command);
      await request('POST', '/api/approvals/' + approval.id, { approved: false });
    }
  }
  assert.deepEqual(manualApprovals, ['sudo systemctl restart example']);
  assert.equal(executions.length, 3);
  const manualEvents = db.turns.at(-1).events.filter((event) => event.type === 'tool');
  assert.ok(manualEvents.slice(0, 3).every((event) => event.risk === 'L0' && event.approved === null));
  assert.equal(manualEvents.at(-1).approved, false);
  console.log('OK: manual mode auto-runs all recognized queries and asks only for the write');

  simulateTimeout = true;
  executions.length = 0;
  plan = [tool(undefined)];
  const recovered = await request('POST', '/api/chat', { machineId: c.id, mode: 'ro', message: 'continue after timeout' });
  const recoveredTurn = (await request('GET', '/api/sessions/' + recovered)).turns[0];
  assert.equal(recoveredTurn.status, 'done');
  const recoveredTools = recoveredTurn.events.filter((event) => event.type === 'tool');
  assert.equal(recoveredTools.length, 2);
  assert.match(recoveredTools[0].output, /timeout: true/);
  assert.equal(recoveredTools[1].command, 'date');
  assert.equal(recoveredTools[1].exitCode, 0);
  simulateTimeout = false;
  const terminal = { machineId: c.id, host: c.host, port: c.port };
  connections.set('one', { ...terminal });
  connections.set('two', { ...terminal });
  const openChat = (id, status) => request('POST', '/api/terminal/' + id + '/chat', { machineId: b.id }, status);
  const beforeOpen = await request('GET', '/api/sessions');
  const ssh = (await openChat('one')).session;
  assert.deepEqual(ssh.machineIds, [c.id]);
  assert.deepEqual(ssh.sshTarget, terminal);
  assert.equal((await openChat('one')).session.id, ssh.id);
  const otherDraft = (await openChat('two')).session;
  assert.notEqual(otherDraft.id, ssh.id);
  assert.deepEqual(await request('GET', '/api/sessions'), beforeOpen, 'opening and reopening leave no history');
  const sshPath = '/api/sessions/' + ssh.id;
  const sshMessage = { sessionId: ssh.id, machineIds: [c.id], message: 'ssh-first-turn' };
  await request('GET', sshPath, undefined, 404);
  await request('POST', '/api/chat', { ...sshMessage, message: '   ' }, 400);
  await request('POST', '/api/chat', { ...sshMessage, machineIds: [c.id, b.id] }, 409);
  await request('POST', '/api/chat', { ...sshMessage, machineIds: [b.id] }, 409);
  assert.deepEqual(await request('GET', '/api/sessions'), beforeOpen, 'rejected sends leave no history');
  assert.equal(await request('POST', '/api/chat', sshMessage), ssh.id);
  assert.equal(db.sessions.length, beforeOpen.length + 1);
  assert.deepEqual(db.sessions.find(s => s.id === ssh.id).sshTarget, terminal);
  await request('PUT', sshPath + '/machines', { machineIds: [b.id] }, 409);
  assert.equal((await openChat('one')).turns.length, 1);
  connections.delete('one');
  await openChat('one', 409);
  await request('POST', '/api/chat', { ...sshMessage, message: 'ssh-next-turn' });
  const savedChat = await request('GET', sshPath);
  assert.equal(savedChat.turns.length, 2);
  assert.equal(savedChat.session.title, 'ssh-first-turn');
  assert.ok(savedChat.turns.every(turn => turn.targets.length === 1 && turn.targets[0].machineId === c.id));
  const boundMachine = db.machines.find(m => m.id === c.id);
  boundMachine.host = 'changed.invalid';
  await request('POST', '/api/chat', sshMessage, 409);
  await openChat('two', 409);
  boundMachine.host = terminal.host;
  connections.delete('two');
  await request('POST', '/api/chat', { ...sshMessage, sessionId: otherDraft.id }, 404);
  assert.equal(db.sessions.length, beforeOpen.length + 1, 'no duplicate after resume or abandoned draft');
  console.log('OK: SSH chat saved on first valid send only, scope locked, history continues after disconnect');
  console.log('OK: a timed-out command returns to the model and the next command completes');
  console.log('OK: repeated commands in full permission, repeated batches and denied-command loops');
  console.log('OK: complete short history, rolling persisted summaries, fallback, lookup isolation and removed-machine history');
  console.log('OK: multi-machine scope, credentials, SSH/SFTP routing, approvals and membership changes');
  console.log('OK: tags, isolated sessions, transcript, rename, resume, deleted target and deletion');
} finally {
  await app.close();
  model.close();
}
