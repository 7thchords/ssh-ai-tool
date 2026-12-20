const fs = require('node:fs');
const path = require('node:path');

function isTheme(value) {
  return value === 'light' || value === 'dark';
}

function readTheme(userDataDir) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(userDataDir, 'theme.json'), 'utf8'));
    return isTheme(value.theme) ? value.theme : 'dark';
  } catch {
    return 'dark';
  }
}

function saveTheme(userDataDir, theme) {
  if (!isTheme(theme)) throw new Error('Invalid theme');
  const file = path.join(userDataDir, 'theme.json');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify({ theme }), 'utf8');
  fs.renameSync(file + '.tmp', file);
}

module.exports = { readTheme, saveTheme, isTheme };
