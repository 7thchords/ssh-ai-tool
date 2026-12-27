import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { SecretStore } from './secrets.js';
import { SshManager } from './ssh/manager.js';
import { Store } from './store.js';
import { now } from './context.js';
import type { AppContext } from './context.js';
import { registerAnsible } from './routes/ansible.js';
import { registerTerminal } from './routes/terminal.js';
import { registerMachineRoutes } from './routes/machines.js';
import { registerCredentialRoutes } from './routes/credentials.js';
import { registerProviderRoutes } from './routes/providers.js';
import { registerChatRoutes } from './routes/chat.js';
import { registerRecordRoutes } from './routes/records.js';
import { registerIssueRoutes } from './routes/issues.js';
import { registerVoiceRoutes } from './routes/voice.js';

export interface StartedServer {
  port: number;
  terminals: Map<string, import('ssh2').Client>;
  close: () => Promise<void>;
}

export async function startServer(options: { port?: number } = {}): Promise<StartedServer> {
  const dataDir = process.env.SSH_AI_DATA_DIR || path.resolve(process.cwd(), 'data');
  const requestedPort = options.port ?? Number(process.env.SSH_AI_PORT || 3060);

  const store = new Store(dataDir);
  const secrets = new SecretStore(dataDir);
  const ssh = new SshManager({
    onFingerprint: (machineId, fingerprint) => {
      const machine = store.data.machines.find((item) => item.id === machineId);
      if (machine && machine.hostFingerprint !== fingerprint) {
        machine.hostFingerprint = fingerprint;
        machine.updatedAt = now();
        store.save();
      }
    },
  });

  if (store.data.providers.length === 0) {
    store.data.providers.push({
      id: crypto.randomUUID(),
      name: 'DeepSeek',
      kind: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      temperature: 0.2,
      supportsTools: true,
      isDefault: true,
      createdAt: now(),
      updatedAt: now(),
    });
    store.save();
  }

  const ctx: AppContext = { store, secrets, ssh };
  const app = Fastify({
    logger: { level: process.env.SSH_AI_LOG_LEVEL || 'info' },
    bodyLimit: 4 * 1024 * 1024,
  });

  const terminals = registerTerminal(app, ctx);
  registerAnsible(app, ctx, dataDir);
  await registerMachineRoutes(app, ctx);
  await registerCredentialRoutes(app, ctx);
  await registerProviderRoutes(app, ctx);
  await registerChatRoutes(app, ctx);
  await registerRecordRoutes(app, ctx);
  await registerIssueRoutes(app, ctx);
  await registerVoiceRoutes(app, ctx);

  app.get('/api/health', async () => ({
    ok: true,
    name: 'ssh-ai',
    version: '0.1.0',
    machines: store.data.machines.length,
    providers: store.data.providers.length,
  }));

  const webDist = process.env.SSH_AI_WEB_DIST || path.resolve(process.cwd(), 'web/dist');
  if (fs.existsSync(path.join(webDist, 'index.html'))) {
    await app.register(fastifyStatic, { root: webDist, prefix: '/' });
    app.setNotFoundHandler((request, reply) => {
      if (request.raw.url?.startsWith('/api/')) return reply.code(404).send({ error: 'not found' });
      return reply.sendFile('index.html');
    });
  }

  await app.listen({ host: '127.0.0.1', port: requestedPort });
  const address = app.server.address();
  const port = address && typeof address === 'object' ? address.port : requestedPort;
  console.log(`SSH AI运维平台 listening on http://127.0.0.1:${port}  (data: ${dataDir})`);

  return {
    port,
    terminals,
    close: async () => {
      ssh.closeAll();
      await app.close();
    },
  };
}

const invokedDirectly = process.argv[1]
  ? pathToFileURL(process.argv[1]).href === import.meta.url
  : false;

if (invokedDirectly) {
  const started = await startServer();
  const shutdown = async () => {
    await started.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
