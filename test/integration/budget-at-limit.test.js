// A hard budget stops at its limit, not when the percentage rounds up to 100, and a warning starts at its line.
import { test, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, adminClient, enrolledUser, usageRecord, postUsage } from '../helpers.js';

let app, admin;
beforeEach(async () => { app = await startApp({ metricsToken: 'metrics-token-1' }); admin = await adminClient(app); });
afterEach(async () => { await app.close(); });

const USD = { metric: 'usd', period: 'month', limit: 1000 };
const TOKENS = { metric: 'tokens', period: 'month', limit: 1_000_000 };
/** Uses `n` US dollars, or tokens for a token budget. The server counts at most 1 billion tokens per record, so larger amounts are split. */
const use = async (d, budget, n) => {
  const usd = budget.metric === 'usd';
  for (let left = usd ? Math.round(n * 1e6) : n; left > 0; left -= 500e6) {
    const input = Math.min(left, 500e6); // Haiku input at $1 per million: one token is one millionth of a dollar
    assert.equal((await postUsage(app, d.token, usageRecord({ input }))).json.accepted, 1);
  }
};
const prompt = async (d) => {
  const r = await fetch(`${app.url}/api/v1/decide`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${d.token}` }, body: JSON.stringify({ event: 'prompt' }) });
  return r.json();
};
/** Decision, tool decision and percentage for a new developer who has used `n`. */
const at = async (budget, n) => {
  const d = await enrolledUser(app, admin, { name: `Used ${n}`, budget });
  await use(d, budget, n);
  const r = await prompt(d);
  return `${r.decision} ${r.tool_decision} ${r.budgets[0].pct}`;
};
const alerts = async (d) => (await admin.get(`/api/activity?user_id=${d.userId}&types=warn,block`)).json.items.reverse()
  .map((a) => `${a.type} ${a.details.pct ?? 'at prompt'}`);

test('a hard budget in USD blocks at the limit and only warns below it', async () => {
  const seen = {};
  for (const n of [999.49, 999.50, 999.60, 999.99, 1000, 1000.01]) seen[n] = await at(USD, n);
  assert.deepEqual(seen, {
    999.49: 'warn allow 99.9', 999.5: 'warn allow 99.9', 999.6: 'warn allow 99.9', 999.99: 'warn allow 99.9',
    1000: 'block block 100', 1000.01: 'block block 100',
  });
});

test('a hard budget in tokens blocks at the limit and only warns below it', async () => {
  const seen = {};
  for (const n of [999_490, 999_600, 999_999, 1_000_000, 1_000_001]) seen[n] = await at(TOKENS, n);
  assert.deepEqual(seen, {
    999490: 'warn allow 99.9', 999600: 'warn allow 99.9', 999999: 'warn allow 99.9',
    1000000: 'block block 100', 1000001: 'block block 100',
  });
});

test('a shared budget counts everybody: the team stops at the limit, not before', async () => {
  const team = (await admin.post('/api/teams', { name: 'Platform' })).json.id;
  await admin.post('/api/budgets', { ...USD, scope: 'team', subject_id: team, per_member: false });
  const a = await enrolledUser(app, admin, { name: 'A', team_id: team });
  const b = await enrolledUser(app, admin, { name: 'B', team_id: team });
  await use(a, USD, 600);
  await use(b, USD, 399.60);
  assert.deepEqual([(await prompt(a)).decision, (await prompt(b)).decision], ['warn', 'warn']);
  await use(b, USD, 0.40);
  assert.deepEqual([(await prompt(a)).decision, (await prompt(b)).decision], ['block', 'block']);
});

test('the warning starts at its line, not when the percentage rounds up to it', async () => {
  const seen = {};
  for (const n of [799.49, 799.50, 799.60, 799.99, 800, 800.01]) seen[n] = (await at(USD, n)).split(' ')[0];
  assert.deepEqual(seen, { 799.49: 'allow', 799.5: 'allow', 799.6: 'allow', 799.99: 'allow', 800: 'warn', 800.01: 'warn' });
});

test('every warning percentage from 1 to 99 starts exactly at its line, in USD and in tokens', async () => {
  const usd = await enrolledUser(app, admin, { name: 'Usd' });
  const tok = await enrolledUser(app, admin, { name: 'Tok' });
  await admin.post('/api/budgets', { scope: 'user', subject_id: usd.userId, metric: 'usd', period: 'month', limit: 1 });
  await admin.post('/api/budgets', { scope: 'user', subject_id: tok.userId, metric: 'tokens', period: 'month', limit: 100_000 });
  const ids = (await admin.get('/api/budgets')).json.items.map((b) => b.id);
  for (let pct = 1; pct < 100; pct++) {
    for (const id of ids) await admin.patch(`/api/budgets/${id}`, { warn_pct: pct });
    await use(usd, { metric: 'usd' }, 0.009999); // one millionth of a dollar short of the line
    await use(tok, TOKENS, 999); // one token short
    assert.deepEqual([(await prompt(usd)).decision, (await prompt(tok)).decision], ['allow', 'allow'], `just below ${pct}%`);
    await use(usd, { metric: 'usd' }, 0.000001);
    await use(tok, TOKENS, 1);
    assert.deepEqual([(await prompt(usd)).decision, (await prompt(tok)).decision], ['warn', 'warn'], `at ${pct}%`);
  }
});

test('a soft budget only warns, and a limit of 0 blocks from the first use', async () => {
  const soft = { ...USD, hard: false };
  assert.deepEqual([await at(soft, 999.99), await at(soft, 1000), await at(soft, 1500)], ['warn allow 99.9', 'warn allow 100', 'warn allow 150']);
  const zero = { ...USD, limit: 0 };
  assert.deepEqual([await at(zero, 0), await at(zero, 0.01)], ['allow allow 0', 'block block 100']);
  const zeroTokens = { ...TOKENS, limit: 0 };
  assert.deepEqual([await at(zeroTokens, 0), await at(zeroTokens, 1)], ['allow allow 0', 'block block 100']);
});

test('the "reached 100%" alert and a full ratio in /metrics come at the limit, once', async () => {
  const d = await enrolledUser(app, admin, { budget: USD });
  const ratio = async () => {
    const text = await (await fetch(`${app.url}/metrics`, { headers: { Authorization: 'Bearer metrics-token-1' } })).text();
    return Number(/^pacegate_budget_used_ratio\{.*\} (\S+)$/m.exec(text)[1]);
  };
  await use(d, USD, 800);
  await use(d, USD, 199.99);
  await prompt(d);
  assert.deepEqual(await alerts(d), ['warn 80']);
  assert.ok(await ratio() < 1);
  await use(d, USD, 0.01);
  await prompt(d);
  await use(d, USD, 1);
  await prompt(d);
  assert.deepEqual(await alerts(d), ['warn 80', 'block 100']);
  assert.ok(await ratio() >= 1);
});

test('texts say 99% until the limit is reached: prompt warning, status line and alert', async () => {
  const soft = { ...USD, hard: false };
  const texts = async (n) => {
    const d = await enrolledUser(app, admin, { name: `Texts ${n}`, budget: soft });
    await use(d, soft, n);
    const r = await prompt(d);
    const alert = (await admin.get(`/api/activity?user_id=${d.userId}&types=warn`)).json.items[0]?.message;
    return [r.reason, r.statusline, alert].map((s) => /(\d+)%/.exec(s)?.[1]).join(' ');
  };
  const seen = {};
  for (const n of [800, 846, 990, 995, 999.99, 1000, 1506]) seen[n] = await texts(n);
  assert.deepEqual(seen, {
    800: '80 80 80', 846: '84 84 84', 990: '99 99 99', 995: '99 99 99', 999.99: '99 99 99', 1000: '100 100 100',
    1506: '151 151 100', // the one alert went out at $1,000
  });
});

test('a stop alert already sent this window just below the limit is not repeated, but a budget change clears it', async () => {
  const d = await enrolledUser(app, admin, { budget: USD });
  const other = await enrolledUser(app, admin, { name: 'Other', budget: USD });
  for (const x of [d, other]) {
    await use(x, USD, 800);
    await use(x, USD, 199.60);
    const b = (await prompt(x)).budgets[0];
    app.alerts.once(`block:${b.id}:${x.userId}:${b.window_start}`); // as sent by a version that stopped at 99.95%
    if (x === other) await admin.patch(`/api/budgets/${b.id}`, { limit: 1000 });
    await use(x, USD, 0.40);
    assert.equal((await prompt(x)).decision, 'block');
  }
  assert.deepEqual(await alerts(d), ['warn 80']);
  assert.deepEqual(await alerts(other), ['warn 80', 'block 100']);
});
