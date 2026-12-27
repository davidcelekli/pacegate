// Budget alerts after an admin changed the budget: the next crossing alerts again, a level still reached does not.
import { test, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, adminClient, enrolledUser, usageRecord, postUsage } from '../helpers.js';

let app, admin;
beforeEach(async () => { app = await startApp(); admin = await adminClient(app); });
afterEach(async () => { await app.close(); });

const MONTH_100 = { metric: 'usd', period: 'month', limit: 100 };
const spend = (d, cost) => postUsage(app, d.token, usageRecord({ cost }));
const prompt = async (d) => {
  const r = await fetch(`${app.url}/api/v1/decide`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${d.token}` }, body: JSON.stringify({ event: 'prompt' }) });
  return (await r.json()).decision;
};
const change = async (id, patch) => assert.equal((await admin.patch(`/api/budgets/${id}`, patch)).status, 200);
const budgetOf = async (d) => (await admin.get('/api/budgets')).json.items.find((b) => b.scope === 'user' && b.subject_id === d.userId).id;
/** The developer's budget alerts, oldest first, as "warn 80" / "block 100" (percent of the limit), or "block at prompt". */
const alerts = async (d) => (await admin.get(`/api/activity?user_id=${d.userId}&types=warn,block`)).json.items.reverse()
  .map((a) => `${a.type} ${a.details.pct ?? 'at prompt'}`);

test('a raised budget gives its own warning and its own stop alert, in the feed and to the webhook', async () => {
  const hits = [];
  const { createServer } = await import('node:http');
  const hook = createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { hits.push(JSON.parse(b)); res.end('ok'); }); });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  try {
    await admin.patch('/api/settings', { alerts: { webhooks: [{ url: `http://127.0.0.1:${hook.address().port}`, kind: 'json', events: ['warn', 'block'] }] } });
    const d = await enrolledUser(app, admin, { budget: MONTH_100 });
    await spend(d, 80);
    await spend(d, 20);
    assert.equal(await prompt(d), 'block');
    await change(await budgetOf(d), { limit: 200 });
    assert.equal(await prompt(d), 'allow');
    await spend(d, 50); // 150 of 200: below the new warning line
    assert.deepEqual(await alerts(d), ['warn 80', 'block 100']);
    await spend(d, 10);
    await spend(d, 40);
    await spend(d, 1);
    assert.equal(await prompt(d), 'block');
    assert.deepEqual(await alerts(d), ['warn 80', 'block 100', 'warn 80', 'block 100']);
    await app.alerts.drain();
    assert.deepEqual(hits.map((h) => `${h.event} ${h.budget.used}/${h.budget.limit}`).sort(), ['block 100/100', 'block 200/200', 'warn 160/200', 'warn 80/100']);
  } finally { hook.close(); }
});

test('a raise that stays above the warning line gives no second warning, only the next stop alert', async () => {
  const d = await enrolledUser(app, admin, { budget: MONTH_100 });
  await spend(d, 80);
  await spend(d, 20);
  await change(await budgetOf(d), { limit: 110 }); // 100 of 110 = 90.9%
  assert.equal(await prompt(d), 'warn');
  await spend(d, 1);
  assert.deepEqual(await alerts(d), ['warn 80', 'block 100']);
  await spend(d, 9);
  assert.deepEqual(await alerts(d), ['warn 80', 'block 100', 'block 100']);
});

test('the prompt check alone alerts again after a raise', async () => {
  const d = await enrolledUser(app, admin, { budget: MONTH_100 });
  const id = await budgetOf(d);
  await spend(d, 80);
  await spend(d, 20);
  await change(id, { limit: 200 }); // 50%
  await change(id, { limit: 120 }); // 83.3%, no usage report in between
  assert.equal(await prompt(d), 'warn');
  assert.equal(await prompt(d), 'warn');
  await change(id, { limit: 100 });
  assert.equal(await prompt(d), 'block');
  assert.equal(await prompt(d), 'block');
  assert.deepEqual(await alerts(d), ['warn 80', 'block 100', 'warn 83.3', 'block at prompt']);
});

test('a lowered budget, a soft/hard switch and an unchanged save repeat nothing', async () => {
  const d = await enrolledUser(app, admin, { budget: MONTH_100 });
  const id = await budgetOf(d);
  await spend(d, 80);
  await spend(d, 20);
  for (const patch of [{ limit: 90 }, { limit: 100 }, { hard: false }, { hard: true }, { warn_pct: 50 }, {}]) {
    await change(id, patch);
    await prompt(d);
    await spend(d, 0.01);
  }
  assert.deepEqual(await alerts(d), ['warn 80', 'block 100']);
});

test('two changes in a row: only the last one counts for what alerts next', async () => {
  const d = await enrolledUser(app, admin, { budget: MONTH_100 });
  const id = await budgetOf(d);
  await spend(d, 80);
  await spend(d, 20);
  await change(id, { limit: 300 });
  await change(id, { limit: 200 });
  await spend(d, 60);
  await spend(d, 40);
  assert.deepEqual(await alerts(d), ['warn 80', 'block 100', 'warn 80', 'block 100']);
  // Raised and put back: the developer was free to work in between, so being stopped again is a new alert.
  await change(id, { limit: 400 });
  await change(id, { limit: 200 });
  assert.equal(await prompt(d), 'block');
  assert.equal(await prompt(d), 'block');
  assert.equal((await alerts(d)).length, 5);
});

test('a higher warning percentage, on the budget or as the organization default, warns again at the new line', async () => {
  const own = await enrolledUser(app, admin, { name: 'Own', budget: { ...MONTH_100, warn_pct: 50 } });
  const org = await enrolledUser(app, admin, { name: 'Default', budget: MONTH_100 });
  await spend(own, 50);
  await spend(org, 80);
  await change(await budgetOf(own), { warn_pct: 70 });
  await admin.patch('/api/settings', { warn_pct: 90 });
  await spend(own, 10); // 60%
  await spend(org, 5); // 85%
  assert.deepEqual([await alerts(own), await alerts(org)], [['warn 50'], ['warn 80']]);
  await spend(own, 10);
  await spend(org, 5);
  assert.deepEqual([await alerts(own), await alerts(org)], [['warn 50', 'warn 70'], ['warn 80', 'warn 90']]);
});

test('another metric or period: the next crossing of the new limit alerts', async () => {
  const d = await enrolledUser(app, admin, { budget: { ...MONTH_100, period: 'day' } });
  const id = await budgetOf(d);
  await spend(d, 80); // Haiku input at $1 per million: 80M tokens
  await spend(d, 20);
  await change(id, { metric: 'tokens', limit: 200e6 });
  await spend(d, 60);
  await spend(d, 40);
  assert.deepEqual(await alerts(d), ['warn 80', 'block 100', 'warn 80', 'block 100']);
  await change(id, { metric: 'usd', period: 'month', limit: 400 }); // on the 1st, day and month start together
  await spend(d, 120);
  await spend(d, 80);
  assert.deepEqual((await alerts(d)).slice(4), ['warn 80', 'block 100']);
});

for (const per_member of [true, false]) {
  test(`team budget (${per_member ? 'each' : 'shared'}): every member who was alerted can be alerted again`, async () => {
    const team = (await admin.post('/api/teams', { name: 'Platform' })).json.id;
    const b = (await admin.post('/api/budgets', { scope: 'team', subject_id: team, per_member, ...MONTH_100 })).json.id;
    const [x, y] = [await enrolledUser(app, admin, { name: 'X', team_id: team }), await enrolledUser(app, admin, { name: 'Y', team_id: team })];
    const both = async () => [(await alerts(x)).length, (await alerts(y)).length];
    if (per_member) {
      await spend(x, 100); await spend(y, 90); // x: stop, y: warning
      await change(b, { limit: 110 }); // x 90.9%: first warning, y 81.8%: still warned
      await spend(x, 1); await spend(y, 1);
      assert.deepEqual(await both(), [2, 1]);
      await change(b, { limit: 200 });
      await spend(x, 99); await spend(y, 69); // x 200: stop, y 160: warning
      assert.deepEqual(await both(), [3, 2]);
    } else {
      await spend(x, 50); await spend(y, 50); // y brings the team to 100: stop for y
      assert.equal(await prompt(x), 'block');
      assert.deepEqual(await both(), [1, 1]);
      await change(b, { limit: 200 });
      await spend(x, 100);
      assert.equal(await prompt(y), 'block');
      assert.deepEqual(await both(), [2, 2]);
    }
  });
}

test('changing budget 1 leaves the alerts of budget 12 alone', async () => {
  const d = await enrolledUser(app, admin, { budget: MONTH_100 });
  for (let i = 2; i <= 12; i++) await admin.post('/api/budgets', { scope: 'user', subject_id: d.userId, ...MONTH_100, limit: i === 12 ? 100 : 1e6 });
  assert.equal(await budgetOf(d), 1);
  await spend(d, 80);
  await spend(d, 20);
  const keys = () => app.db.all("SELECT key FROM alert_keys WHERE key LIKE '%:12:%'").length;
  assert.equal(keys(), 2);
  await change(1, { limit: 1e6 });
  assert.equal(keys(), 2);
  await prompt(d);
  await spend(d, 1);
  assert.equal((await alerts(d)).length, 4, 'two alerts for each of the two budgets, none repeated');
});

test('a budget deleted and made again alerts on its own, also when it gets the old id', async () => {
  const d = await enrolledUser(app, admin, { budget: MONTH_100 });
  const id = await budgetOf(d);
  await spend(d, 80);
  await spend(d, 20);
  assert.equal((await admin.del(`/api/budgets/${id}`)).status, 204);
  assert.equal((await admin.post('/api/budgets', { scope: 'user', subject_id: d.userId, ...MONTH_100, limit: 200 })).json.id, id, 'same id');
  await spend(d, 60);
  await spend(d, 40);
  assert.deepEqual(await alerts(d), ['warn 80', 'block 100', 'warn 80', 'block 100']);
});
