const { dialog, app } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const { createWriteStream } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { pipeline } = require('node:stream/promises');

async function saveAnsibleLog(parent, port, id) {
  if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) {
    throw Error('无效的任务编号');
  }
  const { canceled, filePath } = await dialog.showSaveDialog(parent, {
    title: '保存完整日志',
    defaultPath: path.join(app.getPath('downloads'), 'ansible-' + id + '.log'),
    filters: [
      { name: '日志文件', extensions: ['log'] },
      { name: '文本文件', extensions: ['txt'] },
    ],
    properties: ['showOverwriteConfirmation'],
  });
  if (canceled || !filePath) return false;

  const tmp = path.join(path.dirname(filePath), '.ansible-' + randomUUID() + '.tmp');
  try {
    const response = await fetch('http://127.0.0.1:' + port + '/api/ansible/jobs/' + id + '/download/log', {
      redirect: 'error',
    });
    if (!response.ok || !response.body) throw Error('无法读取完整日志，请检查日志是否已过期');
    await pipeline(response.body, createWriteStream(tmp, { flags: 'wx', mode: 0o600 }));
    await fs.rename(tmp, filePath);
    return true;
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    if (['EACCES', 'EPERM', 'EBUSY'].includes(err.code)) {
      throw Error('无法写入所选位置，请关闭占用该文件的程序或选择其他文件夹');
    }
    throw err;
  }
}

module.exports = { saveAnsibleLog };
