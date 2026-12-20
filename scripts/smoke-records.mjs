const base = 'http://127.0.0.1:3061';

async function waitForServer() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) return;
    } catch {
      /* retry */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('server not ready');
}

async function json(path, init) {
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: response.status, data };
}

await waitForServer();

const credential = await json('/api/credentials', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ name: 'mock-ro', username: 'tester', authType: 'password', secret: 'test' }),
});
if (credential.status !== 200) throw new Error(`credential: ${JSON.stringify(credential)}`);

const machine = await json('/api/machines', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    name: 'mock-01',
    host: '127.0.0.1',
    port: 2222,
    credentialRoId: credential.data.id,
  }),
});
if (machine.status !== 200) throw new Error(`machine: ${JSON.stringify(machine)}`);

const provider = await json('/api/providers', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    name: 'Mock LLM',
    kind: 'custom',
    baseUrl: 'http://127.0.0.1:4010/v1',
    model: 'mock',
    isDefault: true,
    supportsTools: true,
  }),
});
if (provider.status !== 200) throw new Error(`provider: ${JSON.stringify(provider)}`);

const chat = await fetch(`${base}/api/chat`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    machineId: machine.data.id,
    providerId: provider.data.id,
    mode: 'ro',
    message: '看看这台机器的负载',
  }),
});
if (!chat.ok) throw new Error(`chat HTTP ${chat.status}: ${await chat.text()}`);

const reader = chat.body.getReader();
const decoder = new TextDecoder();
let buffer = '';
let runId = null;
let sessionId = null;
let done = false;
while (!done) {
  const { done: finished, value } = await reader.read();
  if (finished) break;
  buffer += decoder.decode(value, { stream: true });
  let split = buffer.indexOf('\n\n');
  while (split >= 0) {
    const block = buffer.slice(0, split);
    buffer = buffer.slice(split + 2);
    const eventLine = block.split('\n').find((line) => line.startsWith('event:'));
    const dataLine = block.split('\n').find((line) => line.startsWith('data:'));
    if (eventLine && dataLine) {
      const event = eventLine.slice(6).trim();
      const data = JSON.parse(dataLine.slice(5).trim());
      if (event === 'meta') {
        runId = data.runId;
        sessionId = data.sessionId;
      }
      if (event === 'done') done = true;
    }
    split = buffer.indexOf('\n\n');
  }
}
if (!runId) throw new Error('no runId');

const history = await json(`/api/sessions/${sessionId}`);
if (history.status !== 200 || history.data.turns.length !== 1) throw new Error('history failed');
const turn = history.data.turns[0];
if (turn.id !== runId) throw new Error('history run mismatch');
if (!turn.events.some((event) => event.type === 'assistant')) throw new Error('history missing assistant');
if (!turn.events.some((event) => event.type === 'tool')) throw new Error('history missing tool');

if (!turn.events.some((event) => event.type === 'tool' && event.output)) {
  throw new Error('history missing tool output');
}

const summarize = await json('/api/issues/summarize', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ runIds: [runId] }),
});
console.log('summarize', summarize.status, summarize.data);
if (summarize.status !== 200 || !summarize.data.summary) throw new Error('summarize failed');

const duplicate = await json('/api/issues/summarize', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ runIds: [runId] }),
});
console.log('duplicate', duplicate.status, duplicate.data.code);
if (duplicate.status !== 409 || duplicate.data.code !== 'ALREADY_SUMMARIZED') {
  throw new Error('duplicate check failed');
}

const issues = await json('/api/issues');
if (issues.status !== 200 || issues.data.length !== 1) throw new Error('issues list failed');

const deleted = await json(`/api/issues/${summarize.data.id}`, { method: 'DELETE' });
if (deleted.status !== 200) throw new Error('delete failed');

const again = await json('/api/issues/summarize', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ runIds: [runId] }),
});
if (again.status !== 200) throw new Error('resummarize after delete failed');

console.log('OK: session history, summarize, duplicate, delete, resummarize');
