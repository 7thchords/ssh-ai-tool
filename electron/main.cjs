const { app, BrowserWindow, Menu, dialog, shell, ipcMain, clipboard } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { readTheme, saveTheme, isTheme } = require('./theme.cjs');

// 窗口切到后台、最小化或被其他窗口遮挡时，Chromium 默认会节流定时器，
// 流式输出会停住。这里关掉节流，让打字队列在后台也能继续跑完。
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

let started = null;
let mainWindow = null;
let logFile = null;
const smoke = process.env.SSH_AI_SMOKE === '1';

function startupLog(message) {
  try {
    if (!logFile) {
      const dir = app.getPath('userData');
      fs.mkdirSync(dir, { recursive: true });
      logFile = path.join(dir, 'startup.log');
    }
    fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${message}\n`);
  } catch {
    /* logging must never prevent the app from starting */
  }
}

process.on('uncaughtException', (error) => {
  startupLog(`uncaughtException: ${error && error.stack ? error.stack : String(error)}`);
});
process.on('unhandledRejection', (reason) => {
  startupLog(`unhandledRejection: ${reason && reason.stack ? reason.stack : String(reason)}`);
});

startupLog(`main loaded, argv=${JSON.stringify(process.argv)}`);

if (!app.requestSingleInstanceLock()) {
  startupLog('single instance lock not acquired, quitting');
  app.quit();
}

app.on('second-instance', () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

async function boot() {
  process.env.SSH_AI_DATA_DIR = process.env.SSH_AI_DATA_DIR || path.join(app.getPath('userData'), 'data');
  process.env.SSH_AI_WEB_DIST = process.env.SSH_AI_WEB_DIST || path.join(__dirname, '..', 'web', 'dist');
  process.env.SSH_AI_LOG_LEVEL = process.env.SSH_AI_LOG_LEVEL || 'warn';

  startupLog(`boot: dataDir=${process.env.SSH_AI_DATA_DIR}, webDist=${process.env.SSH_AI_WEB_DIST}`);
  const entry = pathToFileURL(path.join(__dirname, '..', 'server', 'dist', 'index.js')).href;
  const serverModule = await import(entry);
  startupLog('boot: server module imported');
  started = await serverModule.startServer({ port: 0 });
  startupLog(`boot: server started on port ${started.port}`);
  return started.port;
}

function isAppSender(event) {
  if (!mainWindow || !started || event.sender !== mainWindow.webContents ||
      event.senderFrame !== mainWindow.webContents.mainFrame) return false;
  try {
    return new URL(event.senderFrame.url).origin === 'http://127.0.0.1:' + started.port;
  } catch {
    return false;
  }
}

ipcMain.on('ssh-ai:terminal:paste', (event) => {
  event.returnValue = isAppSender(event) ? clipboard.readText() : '';
});

ipcMain.on('ssh-ai:theme:get', (event) => {
  event.returnValue = isAppSender(event) ? readTheme(app.getPath('userData')) : null;
});

ipcMain.on('ssh-ai:theme:set', (event, theme) => {
  if (!isAppSender(event) || !isTheme(theme)) {
    event.returnValue = false;
    return;
  }
  try {
    saveTheme(app.getPath('userData'), theme);
    mainWindow.setBackgroundColor(theme === 'light' ? '#f5f7fb' : '#0f1115');
    event.returnValue = true;
  } catch (error) {
    startupLog('theme save failed: ' + String(error));
    event.returnValue = false;
  }
});

const { saveAnsibleLog } = require('./ansible-log.cjs');
ipcMain.handle('ssh-ai:ansible:save-log', (event, id) => {
  if (!isAppSender(event)) throw new Error('无效的日志请求');
  return saveAnsibleLog(mainWindow, started.port, id);
});

const transfers = require('./transfers.cjs');
ipcMain.handle('ssh-ai:files', async (event, session, action, params) => {
  if (!isAppSender(event)) throw new Error('无效的文件请求');
  const client = started.terminals.get(session);
  if (client && action === 'places') {
    return Object.entries({ desktop: '桌面', downloads: '下载', documents: '文档', home: '用户目录', pictures: '图片' })
      .map(([key, name]) => ({ name, path: app.getPath(key) }));
  }
  return transfers.request(client, action, params);
});

function createWindow(port) {
  Menu.setApplicationMenu(null);
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 1040,
    minHeight: 660,
    backgroundColor: readTheme(app.getPath('userData')) === 'light' ? '#f5f7fb' : '#0f1115',
    title: 'SSH AI运维平台',
    show: !smoke,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  const trustedOrigin = 'http://127.0.0.1:' + port;
  const windowContents = mainWindow.webContents;
  const isTrusted = (contents, requestingUrl) => {
    if (contents !== windowContents) return false;
    try { return new URL(requestingUrl || contents.getURL()).origin === trustedOrigin; }
    catch { return false; }
  };
  windowContents.session.setPermissionCheckHandler((contents, permission, origin, details) => {
    if (!isTrusted(contents, origin)) return false;
    if (permission === 'media') return details?.mediaType === 'audio';
    return permission === 'clipboard-sanitized-write';
  });
  windowContents.session.setPermissionRequestHandler((contents, permission, callback, details) => {
    const trusted = isTrusted(contents, details?.requestingUrl);
    const audioOnly = permission === 'media' && details?.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio';
    callback(Boolean(trusted && (audioOnly || permission === 'clipboard-sanitized-write')));
  });

  mainWindow.loadURL(`http://127.0.0.1:${port}`);
  startupLog(`window created for http://127.0.0.1:${port}`);

  mainWindow.webContents.on('did-finish-load', () => startupLog('window did-finish-load'));
  mainWindow.webContents.on('did-fail-load', (_event, code, description, url) => {
    startupLog(`window did-fail-load ${code} ${description} ${url}`);
  });
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    startupLog(`render-process-gone ${JSON.stringify(details)}`);
  });

  if (smoke) {
    mainWindow.webContents.once('did-finish-load', () => {
      console.log('smoke: window loaded');
      setTimeout(() => app.quit(), 1500);
    });
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.on('close', (event) => {
    if (!transfers.hasWork()) return;
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning', title: '文件传输', message: '退出平台将取消尚未完成的文件传输。',
      buttons: ['继续传输', '取消传输并退出'], defaultId: 0, cancelId: 0,
    });
    if (choice !== 1) event.preventDefault();
  });
  mainWindow.on('closed', () => {
    transfers.shutdown();
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  startupLog('app ready');
  try {
    const port = await boot();
    createWindow(port);
  } catch (error) {
    startupLog(`boot failed: ${error && error.stack ? error.stack : String(error)}`);
    dialog.showErrorBox('SSH AI运维平台启动失败', error && error.stack ? error.stack : String(error));
    app.quit();
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && started) createWindow(started.port);
  });
});

app.on('window-all-closed', () => {
  startupLog('window-all-closed');
  if (process.platform !== 'darwin') app.quit();
});

app.on('child-process-gone', (_event, details) => {
  startupLog(`child-process-gone ${JSON.stringify(details)}`);
});

let shuttingDown = false;
app.on('before-quit', (event) => {
  startupLog('before-quit');
  if (shuttingDown || !started) return;
  event.preventDefault();
  shuttingDown = true;
  const instance = started;
  started = null;
  transfers.shutdown();
  instance
    .close()
    .catch(() => undefined)
    .finally(() => app.quit());
});
