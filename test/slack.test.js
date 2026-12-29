// Slack app: alerts with buttons, slash command, request signatures, settings.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { Store } from '../src/store.js';
import { Notifier, verifySlackSignature, slackChannelMatches } from '../src/notify/index.js';

const quiet = { info() {}, warn() {}, error() {} };
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bdxmon-slack-'));
const cleanup = [];
after(async () => { for (const f of cleanup.reverse()) await f(); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond) => { for (let i = 0; i < 150 && !cond(); i++) await sleep(20); return cond(); };

const PASS = 'slack-test-pass-1';
const TOKEN = 'xoxb-1234567890-AbCdEf';
const SECRET = '8f742231b10e8888abcd990001112233';
const CHANNEL = 'C0123456789';
const bad = { scope: 'full', problems: [{ key: 'down', severity: 'crit', message: 'down <!here>', immediate: true }], events: [], data: {} };

async function listen(handler) {
  const s = http.createServer(async (req, res) => {
    const c = []; for await (const d of req) c.push(d);
    handler(req, res, Buffer.concat(c).toString());
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise((r) => { s.close(r); s.closeAllConnections(); }));
  return `http://127.0.0.1:${s.address().port}`;
}

/** Fake slack.com/api: records calls, answers what `reply` says. */
async function fakeSlack() {
  const calls = [];
  const api = { calls, reply: () => ({ ok: true }) };
  api.base = await listen((req, res, body) => {
    calls.push({ method: req.url.slice(1), auth: req.headers.authorization, ...JSON.parse(body) });
    const { status = 200, raw, ...json } = api.reply(calls.length);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(raw ?? JSON.stringify(json));
  });
  return api;
}

function sign(body, { secret = SECRET, ts = Math.floor(Date.now() / 1000) } = {}) {
  return { ts: String(ts), sig: `v0=${crypto.createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}` };
}

/** A running monitor with Slack set up, and fake Slack servers on both sides. */
async function startApp({ configure = true } = {}) {
  const api = await fakeSlack();
  const hooks = [];
  const hooksBase = `${await listen((req, res, body) => { hooks.push({ path: req.url, ...JSON.parse(body) }); res.end('ok'); })}/`;
  const app = createApp({ dataDir: tmpDir(), port: 0, host: '127.0.0.1', adminPassword: PASS, noScheduler: true, cookieSecure: false, publicUrl: 'https://mon.example', log: quiet, slackBase: api.base, slackHooksBase: hooksBase });
  const { port } = await app.start();
  cleanup.push(() => app.stop());
  app.store.settings.networks.mainnet.enabled = false; // no real RPC calls from tests
  const base = `http://127.0.0.1:${port}`;
  const headers = { 'content-type': 'application/json', 'x-bdxmon': '1' };
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers, body: JSON.stringify({ password: PASS }) });
  headers.cookie = login.headers.get('set-cookie').split(';')[0];
  const admin = async (p, method = 'GET', body = undefined) => {
    const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, text, json };
  };
  if (configure) {
    const r = await admin('/api/settings', 'PUT', { notify: { webpush: { enabled: false }, desktop: { enabled: false }, slack: { enabled: true, botToken: TOKEN, channel: CHANNEL, signingSecret: SECRET } } });
    assert.equal(r.status, 200, r.text);
  }
  // What Slack sends: a signed form post, without our cookie or CSRF header. Like Slack, the
  // helpers below put a fresh trigger id into every request, so no two are the same bytes.
  let triggers = 0;
  const trigger = () => `${Date.now()}.${++triggers}.${crypto.randomBytes(8).toString('hex')}`;
  const slackPost = async (p, fields, opts = {}) => {
    const body = new URLSearchParams(fields).toString();
    const { ts, sig } = sign(body, opts);
    const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': ts, 'x-slack-signature': opts.sig ?? sig }, body });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* empty or text */ }
    return { status: r.status, text, json };
  };
  const command = (text, { secret, ts, sig, ...extra } = {}) => slackPost('/api/slack/commands',
    { command: '/beldex', text, channel_id: CHANNEL, channel_name: 'ops', user_id: 'U0AAA111', response_url: `${hooksBase}commands/1`, trigger_id: trigger(), ...extra }, { secret, ts, sig });
  const action = (actionId, value, { secret, ts, sig, ...extra } = {}) => slackPost('/api/slack/actions', {
    payload: JSON.stringify({ type: 'block_actions', user: { id: 'U0BBB222' }, channel: { id: CHANNEL, name: 'ops' }, actions: [{ action_id: actionId, value }], response_url: `${hooksBase}actions/1`, trigger_id: trigger(), ...extra }),
  }, { secret, ts, sig });
  return { app, base, admin, api, hooks, hooksBase, slackPost, command, action };
}

async function notifierSetup(publicUrl = 'https://mon.example') {
  const store = new Store(tmpDir());
  cleanup.push(() => store.close());
  const api = await fakeSlack();
  store.updateSettings({ notify: { webpush: { enabled: false }, desktop: { enabled: false }, slack: { enabled: true, botToken: TOKEN, channel: '#ops-alerts' } } });
  return { store, api, n: new Notifier(store, { publicUrl, log: quiet, slackBase: api.base }) };
}

// ---------------------------------------------------------------- delivery

test('slack: alerts are Block Kit messages with buttons, and text is escaped', async () => {
  const { n, api } = await notifierSetup();
  const r = await n.send({ title: 'node<1> CRITICAL', body: 'Service <!channel> & <@U1> is failed', severity: 'crit', kind: 'fire', url: '#/t/t1', alertId: 't1:svc:x', targetId: 't1' });
  assert.deepEqual(r, { delivered: true, results: { slack: 'ok' } });
  const m = api.calls[0];
  assert.deepEqual([m.method, m.auth, m.channel, m.unfurl_links], ['chat.postMessage', `Bearer ${TOKEN}`, '#ops-alerts', false]);
  assert.equal(m.text, '🔴 node&lt;1&gt; CRITICAL — Service &lt;!channel&gt; &amp; &lt;@U1&gt; is failed');
  assert.deepEqual(m.blocks.map((b) => b.type), ['header', 'section', 'context', 'actions']);
  assert.deepEqual(m.blocks[0].text, { type: 'plain_text', text: '🔴 node<1> CRITICAL', emoji: true }, 'plain text is shown as is');
  assert.deepEqual(m.blocks[1].text, { type: 'mrkdwn', text: 'Service &lt;!channel&gt; &amp; &lt;@U1&gt; is failed' });
  assert.match(m.blocks[2].elements[0].text, /^Critical · New alert · Beldex Ops Monitor · <!date\^\d+\^\{date_short_pretty\} \{time\}\|[^>]+>$/);
  assert.deepEqual(m.blocks[3].elements.map((e) => [e.action_id, e.text.text, e.value ?? e.url]), [
    ['ack', 'Acknowledge', 't1:svc:x'], ['snooze', 'Snooze 1 h', 't1:svc:x'], ['open', 'Open monitor', 'https://mon.example/#/t/t1'],
  ]);

  // A recovery has nothing left to acknowledge; a long text stays inside Slack's limits.
  await n.send({ title: 'node recovered', body: '&'.repeat(5000), severity: 'ok', kind: 'resolve', url: '#/t/t1', alertId: 't1:svc:x', force: true });
  const rec = api.calls[1];
  assert.deepEqual(rec.blocks.at(-1).elements.map((e) => e.action_id), ['open']);
  assert.ok(rec.blocks[1].text.text.length <= 2900 && rec.text.length <= 2900);
  assert.match(rec.blocks[1].text.text, /^(&amp;)+…$/);
  assert.match(rec.blocks[2].elements[0].text, /^OK · Recovered · /);

  // No public address and no alert: no buttons at all.
  const bare = await notifierSetup('');
  await bare.n.send({ title: 'Test notification', severity: 'info', kind: 'test', force: true });
  assert.deepEqual(bare.api.calls[0].blocks.map((b) => b.type), ['header', 'context']);
});

test('slack: an "ok: false" answer is an error that names the problem; rate limits are retried', async () => {
  const { n, api, store } = await notifierSetup();
  api.reply = () => ({ ok: false, error: 'not_in_channel' });
  let r = await n.send({ title: 'T', body: 'B', severity: 'crit' });
  assert.deepEqual(r, { delivered: false, results: { slack: 'error: Slack: not_in_channel — invite the app to the channel (/invite @your-app)' } });
  api.reply = () => ({ ok: false, error: 'some_new_error' });
  assert.equal((await n.send({ title: 'T', severity: 'crit' })).results.slack, 'error: Slack: some_new_error');
  api.reply = () => ({ raw: '<html>bad request</html>', status: 400 });
  assert.equal((await n.send({ title: 'T', severity: 'crit' })).results.slack, 'error: Slack: HTTP 400');

  api.calls.length = 0;
  api.reply = (count) => (count === 1 ? { status: 429, ok: false, error: 'ratelimited' } : { ok: true });
  r = await n.send({ title: 'T', severity: 'crit' });
  assert.deepEqual([r.delivered, api.calls.length], [true, 2]);

  store.updateSettings({ notify: { slack: { channel: '' } } });
  assert.equal((await n.send({ title: 'T', severity: 'crit' })).results.slack, 'error: Slack channel not set');
  store.updateSettings({ notify: { slack: { channel: 'C0123456789', botToken: '' } } });
  assert.equal((await n.send({ title: 'T', severity: 'crit' })).results.slack, 'error: Slack bot token not set');
});

test('slack: delayed answers go to hooks.slack.com and nowhere else', async () => {
  let hits = 0;
  const other = await listen((_q, res) => { hits++; res.end('ok'); });
  const store = new Store(tmpDir());
  cleanup.push(() => store.close());
  const n = new Notifier(store, { log: quiet }); // the real default
  for (const url of [`${other}/x`, 'https://hooks.slack.com.evil.example/x', 'https://evil.example/https://hooks.slack.com/', 'http://hooks.slack.com/services/x',
    'https://hooks.slack.com@evil.example/x', 'https://hooks.slack.com:8443/x', 'file:///etc/passwd', '', undefined]) {
    await assert.rejects(n.slackRespond(url, { text: 'x' }), /response_url/, String(url));
  }
  assert.equal(hits, 0);
  assert.equal(n.slackHooksBase, 'https://hooks.slack.com/');
});

// ---------------------------------------------------------------- signatures

test('slack: request signatures (good, wrong, stale, replayed with another body)', () => {
  const now = 1_700_000_000_000;
  const ts = now / 1000;
  const body = 'command=%2Fbeldex&text=status';
  const { sig } = sign(body, { ts });
  // Slack's documented example.
  assert.equal(verifySlackSignature('8f742231b10e8888abcd99yyyzzz85a5', '1531420618',
    'token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c',
    'v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503', 1531420618000), true);
  assert.equal(verifySlackSignature(SECRET, String(ts), body, sig, now), true);
  assert.equal(verifySlackSignature(SECRET, String(ts), Buffer.from(body), sig, now + 299_000), true);
  assert.equal(verifySlackSignature(SECRET, String(ts), body, sig, now + 301_000), false, 'older than five minutes');
  assert.equal(verifySlackSignature(SECRET, String(ts), body, sig, now - 301_000), false, 'from the future');
  assert.equal(verifySlackSignature(SECRET, String(ts), `${body}&text=ack`, sig, now), false);
  assert.equal(verifySlackSignature(SECRET, String(ts + 1), body, sig, now), false);
  assert.equal(verifySlackSignature('0'.repeat(32), String(ts), body, sig, now), false);
  for (const s of ['', undefined, 'v0=', sig.slice(0, -1), sig.toUpperCase(), sig.replace('v0=', 'v1=')]) assert.equal(verifySlackSignature(SECRET, String(ts), body, s, now), false, String(s));
  for (const t of ['', undefined, 'abc', '1e9', `${ts}.5`]) assert.equal(verifySlackSignature(SECRET, t, body, sig, now), false, String(t));
  assert.equal(verifySlackSignature('', String(ts), body, sign(body, { secret: 'x', ts }).sig, now), false, 'no secret, no access');

  assert.equal(slackChannelMatches('C0123456789', 'C0123456789', 'ops'), true);
  assert.equal(slackChannelMatches('C0123456789', 'C0999999999', 'ops'), false);
  assert.equal(slackChannelMatches('#ops', 'C0999999999', 'ops'), true);
  assert.equal(slackChannelMatches('#ops', 'C0999999999', 'general'), false);
  assert.equal(slackChannelMatches('#ops', 'C0999999999', undefined), false);
  assert.equal(slackChannelMatches('', undefined, undefined), false);
});

test('slack: endpoints exist only when set up, and only for requests Slack signed', async () => {
  const { app, base, admin, command, action, slackPost } = await startApp({ configure: false });
  const set = (slack) => admin('/api/settings', 'PUT', { notify: { slack } });
  assert.equal((await command('status')).status, 404, 'off by default');
  await set({ enabled: true, botToken: TOKEN, channel: CHANNEL });
  assert.equal((await command('status')).status, 404, 'no signing secret yet');
  await set({ signingSecret: SECRET, commands: false });
  assert.equal((await command('status')).status, 404, 'commands switched off');
  assert.equal((await action('ack', 'x')).status, 404);
  await set({ commands: true, enabled: false });
  assert.equal((await command('status')).status, 404, 'Slack switched off');
  await set({ enabled: true });

  assert.equal((await command('status')).status, 200);
  assert.equal((await command('pause 30', { sig: `v0=${'0'.repeat(64)}` })).status, 401);
  assert.equal((await command('pause 30', { secret: 'f'.repeat(32) })).status, 401);
  assert.equal((await command('pause 30', { ts: Math.floor(Date.now() / 1000) - 400 })).status, 401, 'stale');
  assert.equal((await action('ack', 'x', { sig: 'nope' })).status, 401);
  const unsigned = await fetch(`${base}/api/slack/commands`, { method: 'POST', body: 'text=pause', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-bdxmon': '1' } });
  assert.deepEqual([unsigned.status, await unsigned.json()], [401, { error: 'Invalid Slack signature' }]);
  assert.equal(app.store.settings.notify.pausedUntil, 0, 'nothing unsigned was obeyed');

  assert.equal((await slackPost('/api/slack/actions', { payload: '{not json' })).status, 400);
  assert.equal((await slackPost('/api/slack/actions', {})).status, 400);
  assert.equal((await slackPost('/api/slack/commands', { ssl_check: '1' })).status, 200);
  assert.equal((await slackPost('/api/slack/commands', { text: 'x'.repeat(300 * 1024) })).status, 413);
});

test('slack: a signed request is obeyed once — a copy of it sent again is refused', async () => {
  const { app, base, command } = await startApp();
  // Someone who can read one request on its way (a proxy log, a debugging tool) has a body and
  // a signature that stay valid for five minutes. Before, sending them again paused the alerts again.
  const body = new URLSearchParams({ command: '/beldex', text: 'pause 600', channel_id: CHANNEL, user_id: 'U0AAA111', trigger_id: '13345224609.738474920.8088930838d88f008e0' }).toString();
  const { ts, sig } = sign(body, { ts: Math.floor(Date.now() / 1000) - 120 });
  const send = (path = '/api/slack/commands') => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': ts, 'x-slack-signature': sig }, body });
  assert.equal((await send()).status, 200);
  assert.ok(app.store.settings.notify.pausedUntil > Date.now());
  assert.match((await command('resume')).json.text, /resumed/);
  const again = await send();
  assert.deepEqual([again.status, await again.json()], [401, { error: 'Invalid Slack signature' }]);
  assert.equal((await send('/api/slack/actions')).status, 401, 'nor on the other endpoint');
  assert.equal(app.store.settings.notify.pausedUntil, 0, 'the copy changed nothing');
  // The same command typed again is a new request with a new signature.
  assert.match((await command('pause 600')).json.text, /paused/);
  assert.match((await command('pause 600')).json.text, /paused/);

  // What is remembered is bounded by time: once a signature is too old to be accepted, it is forgotten.
  const { slack } = app;
  const now = Date.now();
  const at = (sec) => { const b = `text=status&n=${sec}`; const x = sign(b, { ts: sec }); return [{ 'x-slack-request-timestamp': x.ts, 'x-slack-signature': x.sig }, Buffer.from(b)]; };
  const t0 = Math.floor(now / 1000);
  slack.seen.clear();
  assert.equal(slack.verify(...at(t0), now), true);
  assert.equal(slack.verify(...at(t0), now + 299_000), false, 'still inside the window: remembered');
  assert.equal(slack.verify(...at(t0 + 250), now + 250_000), true);
  assert.equal(slack.seen.size, 2);
  assert.equal(slack.verify(...at(t0 + 400), now + 400_000), true);
  assert.deepEqual(slack.seen.size, 2, 'the first one has expired and is gone');
  assert.equal(slack.verify(...at(t0), now + 400_000), false, 'and is refused for its age now');
  // A request that does not verify is not remembered.
  const [h, b] = at(t0 + 401);
  assert.equal(slack.verify({ ...h, 'x-slack-signature': 'v0=00' }, b, now + 401_000), false);
  assert.equal(slack.verify(h, b, now + 401_000), true);
});

// ---------------------------------------------------------------- slash command

test('slack: every slash command, from the configured channel only', async () => {
  const { app, admin, command, hooks, hooksBase } = await startApp();
  const { store, engine } = app;
  store.targets.push({ id: 't1', type: 'server', name: 'node<1>' }, { id: 't2', type: 'server', name: 'node-2' });
  engine.processResult(store.getTarget('t1'), bad, Date.now());
  engine.outbox.length = 0;
  const say = async (text, extra) => (await command(text, extra)).json;

  // Someone in another channel (or a DM) gets a refusal only they can see.
  for (const extra of [{ channel_id: 'C0999999999' }, { channel_id: 'D0123456789', channel_name: 'directmessage' }, { channel_id: '' }]) {
    assert.deepEqual(await say('pause 60', extra), { response_type: 'ephemeral', text: `This monitor only takes commands in <#${CHANNEL}>.` });
    assert.deepEqual(await say('ack', extra), { response_type: 'ephemeral', text: `This monitor only takes commands in <#${CHANNEL}>.` });
  }
  assert.deepEqual([store.settings.notify.pausedUntil, store.alerts['t1:down'].acked], [0, false]);

  const status = await say('');
  assert.equal(status.response_type, 'ephemeral');
  assert.match(status.text, /^\*Beldex Ops Monitor\*\n🟢 0 {2}🟠 0 {2}🔴 1 {2}⚪ 1 {2}\(2 targets\)\n\n🔴 \*node&lt;1&gt;\*: down &lt;!here&gt;$/);
  assert.deepEqual(await say('STATUS  '), status);
  assert.deepEqual(await say('alerts'), { response_type: 'ephemeral', text: '🔴 *node&lt;1&gt;*: down &lt;!here&gt;' });

  assert.deepEqual(await say('ack'), { response_type: 'in_channel', text: 'Acknowledged 1 alert(s) (<@U0AAA111>)' });
  assert.equal(store.alerts['t1:down'].acked, true);
  assert.match(store.events[0].message, /^Acknowledged via slack: /);
  assert.match((await say('alerts')).text, /_\(ack\)_$/);

  const before = Date.now();
  assert.deepEqual(await say('pause 30'), { response_type: 'in_channel', text: '⏸ Notifications paused for 30m (<@U0AAA111>)' });
  assert.ok(Math.abs(store.settings.notify.pausedUntil - before - 30 * 60000) < 5000);
  assert.match(store.events[0].message, /^Notifications paused for 30m via Slack$/);
  assert.match((await say('status')).text, /^\*Beldex Ops Monitor\* — _notifications paused_\n/);
  assert.match((await say('pause')).text, /paused for 1h 0m/);
  assert.match((await say('pause soon', { user_id: 'not-a-user-id' })).text, /^⏸ Notifications paused for 1h 0m$/);
  assert.deepEqual(await say('resume'), { response_type: 'in_channel', text: '▶️ Notifications resumed (<@U0AAA111>)' });
  assert.equal(store.settings.notify.pausedUntil, 0);

  const help = await say('help');
  assert.equal(help.response_type, 'ephemeral');
  assert.equal(help.text, ['*Beldex Ops Monitor*', '`/beldex status` — overview', '`/beldex alerts` — open alerts', '`/beldex ack` — acknowledge all',
    '`/beldex pause [min]` — pause notifications', '`/beldex resume` — resume', '`/beldex check` — run checks now', '`/beldex help` — this list'].join('\n'));
  assert.deepEqual(await say('dance'), help);
  assert.match((await say('help', { command: '/nodes' })).text, /`\/nodes status`/);
  assert.match((await say('help', { command: '/x <!channel>' })).text, /`\/beldex status`/);

  // A configured "#name" is matched by name.
  await admin('/api/settings', 'PUT', { notify: { slack: { channel: '#ops' } } });
  assert.equal((await say('alerts', { channel_id: 'C0777777777', channel_name: 'ops' })).text.startsWith('🔴'), true);
  assert.deepEqual(await say('alerts', { channel_id: 'C0777777777', channel_name: 'general' }), { response_type: 'ephemeral', text: 'This monitor only takes commands in #ops.' });
  await admin('/api/settings', 'PUT', { notify: { slack: { channel: CHANNEL } } });

  // "check" answers within Slack's three seconds and reports through the response_url.
  let evil = 0;
  const elsewhere = await listen((_q, res) => { evil++; res.end('ok'); });
  assert.deepEqual(await say('check', { response_url: `${elsewhere}/steal` }), { response_type: 'ephemeral', text: '⏳ Running all checks…' });
  assert.deepEqual(await say('check'), { response_type: 'ephemeral', text: '⏳ Running all checks…' });
  assert.ok(await until(() => hooks.length === 1), 'the result is posted');
  assert.deepEqual([hooks[0].path, hooks[0].response_type, hooks[0].replace_original], ['/commands/1', 'ephemeral', true]);
  assert.match(hooks[0].text, /^\*Beldex Ops Monitor\*\n/);
  assert.ok(store.runtime.lastCycle, 'a cycle really ran');
  await sleep(100);
  assert.deepEqual([evil, hooks.length, hooksBase.startsWith('http://127.0.0.1')], [0, 1, true], 'a response_url on another host is never called');
});

// ---------------------------------------------------------------- buttons

test('slack: the Acknowledge and Snooze buttons act on the alert and update the message', async () => {
  const { app, api, action, hooks, admin } = await startApp();
  const { store, engine } = app;
  store.targets.push({ id: 't1', type: 'server', name: 'node-1' });
  engine.processResult(store.getTarget('t1'), bad, Date.now());
  await engine.flushOutbox();
  const posted = api.calls[0];
  assert.deepEqual(posted.blocks.at(-1).elements.map((e) => e.action_id), ['ack', 'snooze', 'open'], 'the alert went out with buttons');
  const message = { text: posted.text, ts: '1700000000.000100', blocks: posted.blocks };
  const alert = store.alerts['t1:down'];

  // Not from the configured channel: refused, nothing changes.
  assert.equal((await action('ack', 't1:down', { message, channel: { id: 'C0999999999', name: 'random' } })).status, 200);
  assert.ok(await until(() => hooks.length === 1));
  assert.deepEqual(hooks[0], { path: '/actions/1', response_type: 'ephemeral', replace_original: false, text: `This monitor only takes commands in <#${CHANNEL}>.` });
  assert.equal(alert.acked, false);

  const snooze = await action('snooze', 't1:down', { message });
  assert.deepEqual([snooze.status, snooze.text], [200, '']);
  assert.ok(Math.abs(alert.snoozedUntil - Date.now() - 3600e3) < 5000);
  assert.equal(alert.acked, true);
  assert.match(store.events[0].message, /^Snoozed for 1h 0m via slack: /);
  assert.ok(await until(() => hooks.length === 2));
  assert.equal(hooks[1].replace_original, true);
  assert.equal(hooks[1].text, posted.text);
  assert.deepEqual(hooks[1].blocks.map((b) => b.type), ['header', 'section', 'context', 'actions', 'context']);
  assert.deepEqual(hooks[1].blocks[3].elements.map((e) => e.action_id), ['open'], 'the used buttons are gone, the link stays');
  assert.deepEqual(hooks[1].blocks[4].elements, [{ type: 'mrkdwn', text: '😴 Snoozed for 1 h by <@U0BBB222>' }]);

  alert.acked = false; alert.snoozedUntil = null;
  await action('ack', 't1:down', { message });
  assert.ok(await until(() => hooks.length === 3));
  assert.deepEqual([alert.acked, alert.snoozedUntil], [true, null]);
  assert.equal(hooks[2].blocks.at(-1).elements[0].text, '✅ Acknowledged by <@U0BBB222>');

  // Alert already resolved, unknown ids, and odd payloads.
  await action('ack', 't1:gone', { message });
  assert.ok(await until(() => hooks.length === 4));
  await action('ack', '__proto__', { message: { blocks: 'x' }, user: { id: '<!channel>' } });
  assert.ok(await until(() => hooks.length === 5));
  assert.equal(hooks[3].blocks.at(-1).elements[0].text, 'ℹ️ This alert is no longer open');
  assert.deepEqual(hooks[4].blocks, [{ type: 'context', elements: [{ type: 'mrkdwn', text: 'ℹ️ This alert is no longer open' }] }]);
  // The link button and other interactions need an answer, nothing more.
  assert.equal((await action('open', undefined, { message })).status, 200);
  assert.equal((await action('ack', 't1:down', { type: 'view_submission' })).status, 200);
  await sleep(100);
  assert.equal(hooks.length, 5);

  // The test button in Settings uses the same channel.
  const t = await admin('/api/notify/test', 'POST', { channel: 'slack' });
  assert.deepEqual(t.json, { delivered: true, results: { slack: 'ok' } });
  assert.equal(api.calls.at(-1).blocks[0].text.text, '🔵 Test notification');
});

// ---------------------------------------------------------------- settings

test('slack: settings are validated, secrets never leave the server', async () => {
  const { app, admin, base } = await startApp({ configure: false });
  const put = (slack) => admin('/api/settings', 'PUT', { notify: { slack } });
  assert.deepEqual(app.store.settings.notify.slack, { enabled: false, botToken: '', channel: '', signingSecret: '', commands: true });
  for (const badValue of [{ botToken: 'not-a-token' }, { botToken: 'xoxa-123' }, { botToken: 'xoxb-12 34' }, { botToken: `xoxb-${'a'.repeat(200)}` },
    { channel: 'general' }, { channel: '#Has Space' }, { channel: 'c0123456789' }, { channel: 'C01' }, { channel: `#${'a'.repeat(81)}` }, { channel: 'U0123456789' },
    { signingSecret: 'short' }, { signingSecret: 'z'.repeat(32) }, { signingSecret: 'a'.repeat(65) }, { botToken: { a: 1 } }]) {
    assert.equal((await put(badValue)).status, 400, JSON.stringify(badValue));
  }
  for (const channel of ['C0123456789', 'G0123ABCDEF', 'D0123456789', '#ops-alerts', '#node.alerts_2']) assert.equal((await put({ channel })).status, 200, channel);

  const upper = 'ABCDEF0123456789ABCDEF0123456789';
  const r = await put({ enabled: 1, commands: 0, botToken: 'xoxp-9876-user-Token', channel: CHANNEL, signingSecret: upper });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.settings.notify.slack, { enabled: true, botToken: '', channel: CHANNEL, signingSecret: '', commands: false, botTokenSet: true, signingSecretSet: true });
  assert.deepEqual(app.store.settings.notify.slack, { enabled: true, botToken: 'xoxp-9876-user-Token', channel: CHANNEL, signingSecret: upper, commands: false });

  // Saving other fields keeps the secrets; an empty string clears one.
  await put({ commands: true });
  assert.equal(app.store.settings.notify.slack.botToken, 'xoxp-9876-user-Token');
  const state = await admin('/api/state');
  assert.deepEqual(state.json.settings.notify.slack, { enabled: true, botToken: '', channel: CHANNEL, signingSecret: '', commands: true, botTokenSet: true, signingSecretSet: true });

  await admin('/api/viewer', 'POST', { password: 'viewer-pass-123' });
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-bdxmon': '1' }, body: JSON.stringify({ password: 'viewer-pass-123' }) });
  const viewer = await (await fetch(`${base}/api/state`, { headers: { cookie: login.headers.get('set-cookie').split(';')[0] } })).text();
  const exported = (await admin('/api/export')).text;
  for (const [name, text] of [['admin state', state.text], ['viewer state', viewer], ['export', exported]]) {
    for (const secret of ['xoxp-9876', upper]) assert.ok(!text.includes(secret), `${name} contains ${secret}`);
  }
  for (const [name, text] of [['viewer state', viewer], ['export', exported]]) assert.ok(!/slack|C0123456789/i.test(text), `${name} mentions Slack`);

  const cleared = await put({ botToken: '', signingSecret: '', channel: '' });
  assert.deepEqual(cleared.json.settings.notify.slack, { enabled: true, botToken: '', channel: '', signingSecret: '', commands: true, botTokenSet: false, signingSecretSet: false });
});

test('slack: settings saved before this version get the new defaults', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ settings: { notify: { telegram: { enabled: true, botToken: '1:abc', chatId: '42' } } } }));
  const s = new Store(dir);
  assert.deepEqual(s.settings.notify.slack, { enabled: false, botToken: '', channel: '', signingSecret: '', commands: true });
  assert.equal(s.settings.notify.telegram.chatId, '42');
  s.close();
});
