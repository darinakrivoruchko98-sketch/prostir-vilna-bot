const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const configPath = path.resolve(__dirname, '../src/config.js');

function loadConfig(env) {
  return spawnSync(process.execPath, ['-e', `require(${JSON.stringify(configPath)})`], {
    cwd: __dirname,
    env: { ...process.env, TOKEN: '', TELEGRAM_BOT_TOKEN: '', ...env },
    encoding: 'utf8',
  });
}

test('config requires an environment token', () => {
  const result = loadConfig({});
  assert.equal(result.status, 1);
  assert.match(result.stderr, /TOKEN не встановлено/);
});

test('config accepts both supported token environment variables', () => {
  for (const name of ['TOKEN', 'TELEGRAM_BOT_TOKEN']) {
    const result = loadConfig({ [name]: 'test-token-not-a-real-telegram-token' });
    assert.equal(result.status, 0, result.stderr);
  }
});
