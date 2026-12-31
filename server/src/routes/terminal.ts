import { randomUUID } from 'node:crypto';
import { createConnection, type Socket } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { Client, type ClientChannel } from 'ssh2';
import { WebSocket, WebSocketServer } from 'ws';
import { resolveAccount, type AppContext, type TerminalBinding } from '../context.js';
import { fingerprintOf, sshOptions } from '../ssh/manager.js';
import { registerTerminalChats } from './chat.js';

function serveTerminal(ws: WebSocket, ctx: AppContext, sessions: Map<string, Client>, bindings: Map<string, TerminalBinding>) {
  const client = new Client();
  const sessionId = randomUUID();
  let socket: Socket | undefined;
  let channel: ClientChannel | undefined;
  let closed = false;
  let cols = 80;
  let rows = 24;
  const timer = setTimeout(() => finish('SSH 连接超时'), 25_000);

  function finish(message: string | number = '连接已断开') {
    if (closed) return;
    closed = true;
    sessions.delete(sessionId);
    bindings.delete(sessionId);
    client.emit('terminal-ended');
    clearTimeout(timer);
    if (ws.readyState === WebSocket.OPEN) {
      const event = typeof message === 'number' ? { type: 'exited', code: message } : { type: 'closed', message };
      ws.send(JSON.stringify(event));
      ws.close();
    }
    channel?.close();
    client.end();
    socket?.destroy();
  }

  function output(bytes: Buffer) {
    if (closed || ws.readyState !== WebSocket.OPEN) return;
    ws.send(bytes, (error) => {
      if (error) finish();
      else if (ws.bufferedAmount < 64 * 1024) channel?.resume();
    });
    if (ws.bufferedAmount > 512 * 1024) channel?.pause();
  }

  ws.on('close', () => finish());
  ws.on('error', () => finish());
  client.on('close', () => finish());
  client.on('error', (error) => {
    if (/verification failed|Host denied/i.test(error.message)) finish('主机指纹不匹配，请核实服务器身份');
    else if (/authentication/i.test(error.message)) finish('SSH 认证失败，请检查连接账号和凭据');
    else finish('SSH 连接失败，请检查地址、端口和凭据');
  });

  ws.on('message', (data, binary) => {
    if (closed) return;
    if (binary) {
      if (!channel) return;
      if (!channel.write(data)) ws.pause();
      return;
    }
    try {
      const request = JSON.parse(data.toString());
      if (!Number.isInteger(request.cols) || request.cols < 1 || request.cols > 65535 ||
          !Number.isInteger(request.rows) || request.rows < 1 || request.rows > 65535) {
        return finish('终端尺寸无效');
      }
      cols = request.cols;
      rows = request.rows;
      if (request.type === 'resize') {
        channel?.setWindow(rows, cols, 0, 0);
        return;
      }
      if (request.type !== 'open' || socket) return finish('无效的连接请求');
      const machine = ctx.store.data.machines.find((item) => item.id === request.machineId);
      if (!machine) return finish('机器已移除，请重新选择');
      if (!machine.credentialSshId) return finish('请在机器编辑页配置 SSH 连接账号');
      const { credential, secret } = resolveAccount(ctx, machine, 'ssh');
      if (machine.host !== request.host || machine.port !== request.port ||
          credential.id !== request.credentialId || credential.username !== request.account) {
        return finish('机器地址或账号已变更，请重新选择机器');
      }

      socket = createConnection({ host: machine.host, port: machine.port });
      socket.on('error', () => finish('无法连接到服务器，请检查地址和端口'));
      client.once('ready', () => {
        if (closed) return;
        client.shell({ term: 'linux', rows, cols }, {}, (error, shell) => {
          if (error) return finish('服务器拒绝打开交互式终端');
          if (closed) return shell.close();
          channel = shell;
          clearTimeout(timer);
          shell.on('error', () => finish());
          shell.on('close', (code?: number | null) => finish(typeof code === 'number' ? code : undefined));
          shell.on('drain', () => ws.resume());
          shell.setWindow(rows, cols, 0, 0);
          sessions.set(sessionId, client);
          bindings.set(sessionId, { machineId: machine.id, host: request.host, port: request.port });
          ws.send(JSON.stringify({ type: 'ready', sessionId, ip: socket?.remoteAddress }));
          shell.on('data', output);
          shell.stderr.on('data', output);
        });
      });
      client.connect({
        ...sshOptions(machine, credential, secret),
        sock: socket,
        hostVerifier(key: Buffer) {
          const fingerprint = fingerprintOf(key);
          if (closed || !ctx.store.data.machines.includes(machine) ||
              machine.host !== request.host || machine.port !== request.port ||
              machine.credentialSshId !== request.credentialId) return false;
          if (machine.hostFingerprint) return machine.hostFingerprint === fingerprint;
          machine.hostFingerprint = fingerprint;
          try {
            ctx.store.save();
            return true;
          } catch {
            machine.hostFingerprint = undefined;
            return false;
          }
        },
      });
    } catch {
      finish('打开终端失败，请检查机器配置和 SSH 凭据');
    }
  });
}

export function registerTerminal(app: FastifyInstance, ctx: AppContext) {
  const sessions = new Map<string, Client>();
  const bindings = new Map<string, TerminalBinding>();
  registerTerminalChats(app, ctx, bindings);
  const terminals = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  app.server.on('upgrade', (request, socket, head) => {
    const { host, origin } = request.headers;
    if (request.url !== '/api/terminal' || !host || !/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(host) ||
        origin !== 'http://' + host) {
      socket.destroy();
      return;
    }
    terminals.handleUpgrade(request, socket, head, (ws) => serveTerminal(ws, ctx, sessions, bindings));
  });
  app.addHook('preClose', async () => {
    for (const ws of terminals.clients) ws.terminate();
    terminals.close();
  });
  return sessions;
}
