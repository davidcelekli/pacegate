import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { startApp, adminClient, tmp, runCli, usageRecord, postUsage } from '../helpers.js';
import { runEnroll } from '../../src/cli/enroll.js';

let app, admin, t, managed, bin, home, cfgPath, userId;
const cacheDir = () => join(home, process.platform === 'darwin' ? 'Library/Caches/pacegate' : '.cache/pacegate');

before(async () => {
  app = await startApp();
  admin = await adminClient(app);
  t = tmp();
  managed = join(t.dir, 'managed');
  home = join(t.dir, 'home');
  mkdirSync(home, { recursive: true });
  const u = await admin.post('/api/users', { name: 'Status' });
  userId = u.json.id;
  const code = await admin.post(`/api/users/${userId}/enroll-codes`);
  await runEnroll([app.url, code.json.code, '--yes', '--managed-dir', managed], { log: () => {} });
  bin = join(managed, 'pacegate', 'app', 'bin', 'pacegate.js');
  cfgPath = join(managed, 'pacegate', 'config.json');
});
after(async () => { await app.close(); t.cleanup(); });

async function deadUrl() {
  const dead = createServer();
  await new Promise((r) => dead.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${dead.address().port}`;
  dead.close();
  return url;
}
const status = () => runCli(bin, ['status', '--json'], { env: { HOME: home } });
const readCfg = () => JSON.parse(readFileSync(cfgPath, 'utf8'));

test('status --json exits 1 with an error object when the server is unreachable and nothing is cached', async () => {
  const orig = readCfg();
  try {
    writeFileSync(cfgPath, JSON.stringify({ ...orig, server_url: await deadUrl() }));
    rmSync(join(cacheDir(), 'state.json'), { force: true });
    const r = await status();
    assert.equal(r.code, 1);
    const out = JSON.parse(r.stdout);
    assert.match(out.error, /Could not reach http:\/\/127\.0\.0\.1:/);
  } finally { writeFileSync(cfgPath, JSON.stringify(orig)); }
});

test('status --json prints the cached state and exits 0 when the server is unreachable', async () => {
  const live = await status();
  assert.equal(live.code, 0);
  const me = JSON.parse(live.stdout);
  assert.equal(me.org_name, 'Acme');
  assert.ok(existsSync(join(cacheDir(), 'state.json')));

  const orig = readCfg();
  try {
    writeFileSync(cfgPath, JSON.stringify({ ...orig, server_url: await deadUrl() }));
    const r = await status();
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.stdout), me);
  } finally { writeFileSync(cfgPath, JSON.stringify(orig)); }
});

test('status says 99% until the limit is reached', async () => {
  const b = await admin.post('/api/budgets', { scope: 'user', subject_id: userId, metric: 'usd', period: 'month', limit: 1000 });
  const percent = async () => / (\d+)%  /.exec((await runCli(bin, ['status'], { env: { HOME: home } })).stdout)?.[1];
  const use = (input) => postUsage(app, readCfg().device_token, usageRecord({ input })); // Haiku: one token is one millionth of a dollar
  try {
    await use(500_000_000);
    await use(499_990_000);
    assert.equal(await percent(), '99');
    await use(10_000);
    assert.equal(await percent(), '100');
  } finally { await admin.del(`/api/budgets/${b.json.id}`); }
});
