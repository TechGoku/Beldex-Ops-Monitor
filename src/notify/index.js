import crypto from 'node:crypto';
import webpush from 'web-push';
import { httpRequest, httpDeliver, errMsg, sha256, safeEqual, SEV } from '../util.js';

const ICON = { crit: '🔴', warn: '🟠', info: '🔵', ok: '🟢' };
const SEV_WORD = { crit: 'Critical', warn: 'Warning', info: 'Info', ok: 'OK' };
const KIND_WORD = { fire: 'New alert', escalate: 'Escalated', remind: 'Reminder', resolve: 'Recovered', event: 'Event', digest: 'Digest', summary: 'Daily summary', test: 'Test' };
// What to do about the Slack errors people actually run into.
const SLACK_HINT = {
  not_in_channel: 'invite the app to the channel (/invite @your-app)',
  channel_not_found: 'check the channel, and invite the app if the channel is private',
  invalid_auth: 'the bot token is wrong or was revoked',
  token_revoked: 'the bot token was revoked',
  account_inactive: 'the app was removed from the workspace',
  missing_scope: 'add the chat:write scope and reinstall the app',
  is_archived: 'the channel is archived',
};
const SLACK_MAX_AGE_SEC = 300;
const SLACK_SEEN_MAX = 5000; // signed requests remembered for those five minutes

export function inQuietHours(qh, date = new Date()) {
  if (!qh || !qh.enabled) return false;
  const toMin = (s) => {
    const [h, m] = String(s || '0:0').split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
  };
  const cur = date.getHours() * 60 + date.getMinutes();
  const a = toMin(qh.start);
  const b = toMin(qh.end);
  return a <= b ? cur >= a && cur < b : cur >= a || cur < b;
}

function escHtml(s) {
  return String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

/** Slack mrkdwn uses the same three entities; unescaped, "<!channel>" from a host name would ping everyone. */
const escMrkdwn = escHtml;

/** Escaped mrkdwn of at most `max` characters (escaping makes text longer, so cut first). */
function mrkdwnFit(s, max) {
  let raw = String(s ?? '');
  let out = escMrkdwn(raw);
  while (out.length > max) {
    raw = raw.slice(0, Math.max(0, Math.floor(raw.length * 0.9) - 1));
    out = `${escMrkdwn(raw)}…`;
  }
  return out;
}

/**
 * True when `signature` is Slack's for this request: "v0=" + HMAC-SHA256(signing secret,
 * "v0:<timestamp>:<raw body>"). Old (or future-dated) timestamps are refused so a captured
 * request cannot be replayed later.
 */
export function verifySlackSignature(secret, timestamp, rawBody, signature, now = Date.now()) {
  if (!secret || !/^\d{1,12}$/.test(String(timestamp ?? ''))) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > SLACK_MAX_AGE_SEC) return false;
  const want = `v0=${crypto.createHmac('sha256', secret).update(`v0:${timestamp}:`).update(rawBody).digest('hex')}`;
  return safeEqual(String(signature ?? ''), want);
}

/** Does a Slack request come from the configured channel ("C0123…" or "#name")? */
export function slackChannelMatches(configured, id, name) {
  if (!configured) return false;
  return configured.startsWith('#') ? !!name && configured === `#${name}` : configured === id;
}

export class Notifier {
  constructor(store, {
    publicUrl = '', vapidSubject = 'mailto:admin@localhost', log = console, pushAgent = null,
    telegramBase = 'https://api.telegram.org', slackBase = 'https://slack.com/api', slackHooksBase = 'https://hooks.slack.com/',
  } = {}) {
    this.store = store;
    this.telegramBase = telegramBase;
    this.slackBase = slackBase;
    this.slackHooksBase = slackHooksBase; // tests only: where Slack's response_url may point
    this.pushAgent = pushAgent; // tests only: https.Agent for a local push endpoint
    // Desktop app / open dashboards listening on the live stream (wired up by the server).
    this.live = { count: () => 0, emit: () => {} };
    this.publicUrl = publicUrl;
    this.vapidSubject = vapidSubject;
    this.log = log;
    this.lastResults = {};
  }

  init() {
    if (!this.store.vapid || !this.store.vapid.publicKey) {
      const keys = webpush.generateVAPIDKeys();
      this.store.vapid = { publicKey: keys.publicKey, privateKey: keys.privateKey };
      this.store.saveConfig();
    }
    webpush.setVapidDetails(this.vapidSubject, this.store.vapid.publicKey, this.store.vapid.privateKey);
  }

  get settings() {
    return this.store.settings.notify;
  }

  absUrl(path) {
    if (!this.publicUrl) return null;
    return `${this.publicUrl}/${String(path || '').replace(/^\/+/, '')}`;
  }

  /** Policy gate shared by every channel. */
  shouldDeliver(msg, now = Date.now()) {
    if (msg.force) return { ok: true };
    const n = this.settings;
    if (n.pausedUntil && n.pausedUntil > now) return { ok: false, reason: 'paused' };
    const sev = msg.severity === 'ok' ? 'info' : msg.severity;
    if ((SEV[sev] ?? 0) < (SEV[n.minSeverity] ?? 2)) return { ok: false, reason: 'below-min-severity' };
    if (inQuietHours(n.quietHours, new Date(now)) && !(n.quietHours.allowCritical && msg.severity === 'crit')) {
      return { ok: false, reason: 'quiet-hours' };
    }
    return { ok: true };
  }

  /**
   * Deliver a message to every enabled channel (or only `onlyChannel`).
   * Returns { delivered, reason?, results: {channel: text} }. `delivered` is
   * true only if at least one channel actually reached someone, so an alert
   * raised before any device/channel was set up is retried later.
   */
  async send(msg, { onlyChannel = null } = {}) {
    const gate = this.shouldDeliver(msg);
    if (!gate.ok) return { delivered: false, reason: gate.reason, results: {} };
    const n = this.settings;
    const jobs = [];
    const want = (ch) => (onlyChannel ? onlyChannel === ch : n[ch] && n[ch].enabled);
    if (want('webpush')) jobs.push(['webpush', this.sendWebPush(msg)]);
    if (want('desktop')) jobs.push(['desktop', this.sendLive(msg)]);
    if (want('ntfy')) jobs.push(['ntfy', this.sendNtfy(msg)]);
    if (want('telegram')) jobs.push(['telegram', this.sendTelegram(msg)]);
    if (want('slack')) jobs.push(['slack', this.sendSlack(msg)]);
    if (want('webhook')) jobs.push(['webhook', this.sendWebhook(msg)]);
    const results = {};
    await Promise.all(jobs.map(async ([ch, p]) => {
      try {
        results[ch] = (await p) || 'ok';
      } catch (e) {
        results[ch] = `error: ${errMsg(e)}`;
        this.log.warn(`[notify] ${ch} failed: ${errMsg(e)}`);
      }
    }));
    this.lastResults = { at: Date.now(), results };
    const delivered = Object.values(results).some((r) => !/^(error|skipped)/.test(r));
    return { delivered, results };
  }

  payloadFor(msg) {
    return {
      title: `${ICON[msg.severity] || ''} ${msg.title}`.trim(),
      body: msg.body || '',
      tag: msg.tag || undefined,
      url: msg.url || '/',
      severity: msg.severity,
      alertId: msg.alertId || null,
      targetId: msg.targetId || null,
      ts: Date.now(),
    };
  }

  async sendLive(msg) {
    const n = this.live.count();
    if (!n) return 'skipped: no desktop app connected';
    this.live.emit(this.payloadFor(msg));
    return `sent to ${n} app(s)`;
  }

  async sendWebPush(msg) {
    const subs = this.store.pushSubscriptions;
    if (!subs.length) return 'skipped: no devices subscribed';
    const payload = JSON.stringify(this.payloadFor(msg));
    const options = {
      timeout: 10000,
      TTL: msg.severity === 'crit' ? 6 * 3600 : 3600,
      urgency: msg.severity === 'crit' ? 'high' : 'normal',
    };
    if (msg.tag) options.topic = sha256(msg.tag).slice(0, 32);
    if (this.pushAgent) options.agent = this.pushAgent;
    let ok = 0;
    const failures = [];
    const gone = [];
    await Promise.all(subs.map(async (s) => {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, payload, options);
        ok++;
        s.lastOkAt = Date.now();
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) gone.push(s.id);
        else failures.push(`${s.label || s.id}: ${e.statusCode || ''} ${errMsg(e)}`);
      }
    }));
    if (gone.length) {
      this.store.pushSubscriptions = this.store.pushSubscriptions.filter((s) => !gone.includes(s.id));
      this.log.info(`[notify] removed ${gone.length} expired push subscription(s)`);
    }
    this.store.saveConfig();
    if (!ok && failures.length) throw new Error(failures.join('; '));
    if (!ok) return `skipped: ${gone.length} expired subscription(s) removed`;
    return `sent to ${ok} device(s)${failures.length ? `, ${failures.length} failed` : ''}${gone.length ? `, ${gone.length} expired` : ''}`;
  }

  async sendNtfy(msg) {
    const c = this.settings.ntfy;
    if (!c.topic) throw new Error('ntfy topic not set');
    const priority = { crit: 5, warn: 4, info: 3, ok: 3 }[msg.severity] || 3;
    const tags = { crit: ['rotating_light'], warn: ['warning'], info: ['information_source'], ok: ['white_check_mark'] }[msg.severity] || [];
    const click = this.absUrl(msg.url);
    const body = JSON.stringify({
      topic: c.topic,
      title: msg.title,
      message: msg.body || msg.title,
      priority,
      tags,
      ...(click ? { click } : {}),
    });
    const headers = { 'content-type': 'application/json' };
    if (c.token) headers.authorization = `Bearer ${c.token}`;
    const res = await httpDeliver(String(c.server || 'https://ntfy.sh').replace(/\/+$/, '') + '/', { method: 'POST', headers, body, timeoutMs: 10000 });
    if (res.status >= 300) throw new Error(`HTTP ${res.status}: ${res.body.slice(0, 200)}`);
    return 'ok';
  }

  async telegramApi(method, params, timeoutMs = 15000) {
    const c = this.settings.telegram;
    if (!c.botToken) throw new Error('Telegram bot token not set');
    const request = method === 'sendMessage' ? httpDeliver : httpRequest;
    const res = await request(`${this.telegramBase}/bot${c.botToken}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      timeoutMs,
    });
    let json;
    try { json = JSON.parse(res.body); } catch { throw new Error(`HTTP ${res.status}`); }
    if (!json.ok) throw new Error(json.description || `HTTP ${res.status}`);
    return json.result;
  }

  async sendTelegram(msg, chatIdOverride) {
    const c = this.settings.telegram;
    const chatId = chatIdOverride || c.chatId;
    if (!chatId) throw new Error('Telegram chat id not set');
    const link = this.absUrl(msg.url);
    const text = msg.raw
      ? msg.body
      : `${ICON[msg.severity] || ''} <b>${escHtml(msg.title)}</b>\n${escHtml(String(msg.body || '').slice(0, 3000))}${link ? `\n<a href="${escHtml(link)}">Open monitor</a>` : ''}`;
    await this.telegramApi('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true });
    return 'ok';
  }

  async slackApi(method, params) {
    const c = this.settings.slack;
    if (!c.botToken) throw new Error('Slack bot token not set');
    const res = await httpDeliver(`${this.slackBase}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${c.botToken}` },
      body: JSON.stringify(params),
      timeoutMs: 10000,
    });
    let json;
    try { json = JSON.parse(res.body); } catch { throw new Error(`Slack: HTTP ${res.status}`); }
    // Slack answers 200 with ok:false when it refuses a call.
    if (!json.ok) {
      const name = typeof json.error === 'string' ? json.error.slice(0, 80) : `HTTP ${res.status}`;
      throw new Error(`Slack: ${name}${SLACK_HINT[name] ? ` — ${SLACK_HINT[name]}` : ''}`);
    }
    return json;
  }

  /** Block Kit message: header, text, a context line and buttons. */
  slackBlocks(msg) {
    const icon = ICON[msg.severity] || '';
    const blocks = [{ type: 'header', text: { type: 'plain_text', text: `${icon} ${msg.title}`.trim().slice(0, 150), emoji: true } }];
    if (msg.body) blocks.push({ type: 'section', text: { type: 'mrkdwn', text: mrkdwnFit(msg.body, 2900) } });
    const ts = Math.floor(Date.now() / 1000);
    const about = [SEV_WORD[msg.severity], KIND_WORD[msg.kind], 'Beldex Ops Monitor', `<!date^${ts}^{date_short_pretty} {time}|${new Date(ts * 1000).toISOString()}>`];
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: about.filter(Boolean).join(' · ') }] });
    const buttons = [];
    // Nothing to acknowledge once the alert has cleared.
    if (msg.alertId && msg.kind !== 'resolve' && String(msg.alertId).length <= 2000) {
      buttons.push({ type: 'button', action_id: 'ack', style: 'primary', text: { type: 'plain_text', text: 'Acknowledge' }, value: String(msg.alertId) });
      buttons.push({ type: 'button', action_id: 'snooze', text: { type: 'plain_text', text: 'Snooze 1 h' }, value: String(msg.alertId) });
    }
    const link = this.absUrl(msg.url);
    if (link) buttons.push({ type: 'button', action_id: 'open', text: { type: 'plain_text', text: 'Open monitor' }, url: link });
    if (buttons.length) blocks.push({ type: 'actions', elements: buttons });
    return blocks;
  }

  async sendSlack(msg) {
    const c = this.settings.slack;
    if (!c.channel) throw new Error('Slack channel not set');
    await this.slackApi('chat.postMessage', {
      channel: c.channel,
      // Shown in notifications and by clients that cannot render blocks.
      text: mrkdwnFit(`${ICON[msg.severity] || ''} ${msg.title}${msg.body ? ` — ${msg.body}` : ''}`.trim(), 2900),
      blocks: this.slackBlocks(msg),
      unfurl_links: false,
      unfurl_media: false,
    });
    return 'ok';
  }

  /**
   * Answer a slash command or button later, through the response_url Slack sent with it.
   * Only ever posts to Slack's own hooks host, whatever the request said.
   */
  async slackRespond(responseUrl, body) {
    let u;
    try { u = new URL(String(responseUrl)); } catch { throw new Error('Slack response_url is not a URL'); }
    if (!u.href.startsWith(this.slackHooksBase)) throw new Error('Slack response_url is not on hooks.slack.com');
    const res = await httpDeliver(u.href, { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(body), timeoutMs: 10000 });
    if (res.status >= 300) throw new Error(`Slack: HTTP ${res.status}: ${res.body.slice(0, 200)}`);
  }

  async sendWebhook(msg) {
    const c = this.settings.webhook;
    if (!c.url) throw new Error('Webhook URL not set');
    const link = this.absUrl(msg.url);
    const line = `${ICON[msg.severity] || ''} **${msg.title}**\n${msg.body || ''}${link ? `\n${link}` : ''}`;
    let body;
    // Names and messages come from monitored hosts: they must not be able to ping @everyone / <!channel>.
    if (c.format === 'discord') body = { content: line.slice(0, 1900), allowed_mentions: { parse: [] } };
    else if (c.format === 'slack') body = { text: `${ICON[msg.severity] || ''} *${mrkdwnFit(msg.title, 300)}*\n${mrkdwnFit(msg.body || '', 2900)}${link ? `\n${link}` : ''}` };
    else body = { title: msg.title, body: msg.body, severity: msg.severity, kind: msg.kind, url: link, alertId: msg.alertId || null, targetId: msg.targetId || null, ts: Date.now() };
    const res = await httpDeliver(c.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), timeoutMs: 10000 });
    if (res.status >= 300) throw new Error(`HTTP ${res.status}: ${res.body.slice(0, 200)}`);
    return 'ok';
  }
}

/**
 * Telegram command loop: lets you check and control the monitor from the chat.
 * Only messages from the configured chat id are answered.
 */
export class TelegramCommands {
  constructor(notifier, handlers, log = console) {
    this.n = notifier;
    this.h = handlers;
    this.log = log;
    this.running = false;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.loop();
  }

  stop() {
    this.running = false;
  }

  async loop() {
    while (this.running) {
      const c = this.n.settings.telegram;
      if (!c.enabled || !c.commands || !c.botToken || !c.chatId) {
        await new Promise((r) => setTimeout(r, 10000));
        continue;
      }
      try {
        const updates = await this.n.telegramApi('getUpdates', {
          offset: this.n.store.telegramOffset || 0,
          timeout: 45,
          allowed_updates: ['message'],
        }, 60000);
        for (const u of updates) {
          this.n.store.telegramOffset = u.update_id + 1;
          this.n.store.saveConfig();
          const m = u.message;
          if (!m || !m.text || String(m.chat.id) !== String(c.chatId)) continue;
          await this.handle(m.text.trim());
        }
      } catch (e) {
        this.log.warn(`[telegram] ${errMsg(e)}`);
        await new Promise((r) => setTimeout(r, 15000));
      }
    }
  }

  async reply(text) {
    await this.n.sendTelegram({ raw: true, body: text });
  }

  async handle(text) {
    const [cmdRaw, arg] = text.split(/\s+/, 2);
    const cmd = cmdRaw.replace(/@.*$/, '').toLowerCase();
    try {
      if (cmd === '/status' || cmd === '/start') return await this.reply(this.h.status());
      if (cmd === '/alerts') return await this.reply(this.h.alerts());
      if (cmd === '/ack') return await this.reply(this.h.ackAll());
      if (cmd === '/pause') return await this.reply(this.h.pause(Number(arg) || 60));
      if (cmd === '/resume') return await this.reply(this.h.resume());
      if (cmd === '/check') { await this.h.checkNow(); return await this.reply(this.h.status()); }
      return await this.reply(this.h.help());
    } catch (e) {
      this.log.warn(`[telegram] command failed: ${errMsg(e)}`);
    }
  }
}

/**
 * Slack slash command and message buttons. The server verifies Slack's signature and hands
 * the request over; like the Telegram bot, only the configured channel is obeyed.
 */
export class SlackCommands {
  constructor(notifier, handlers, log = console) {
    this.n = notifier;
    this.h = handlers;
    this.log = log;
    this.seen = new Map(); // signature -> when its timestamp stops being accepted
  }

  get config() {
    return this.n.settings.slack;
  }

  /** Requests are served only once Slack is switched on and can be verified. */
  enabled() {
    const c = this.config;
    return !!(c.enabled && c.commands && c.signingSecret);
  }

  /**
   * True for a request Slack signed that has not been seen before. The signature covers the
   * timestamp and the body, and Slack puts a fresh trigger id into every request, so two
   * real requests never share one; a second arrival of the same signature is a copy of a
   * captured request ("pause", "ack") being sent again inside the five minutes it is valid.
   */
  verify(headers, rawBody, now = Date.now()) {
    const ts = headers['x-slack-request-timestamp'];
    const sig = headers['x-slack-signature'];
    if (!verifySlackSignature(this.config.signingSecret, ts, rawBody, sig, now)) return false;
    for (const [s, until] of this.seen) if (until <= now) this.seen.delete(s);
    // Only Slack can add to this list, so it is full only if something is badly wrong: refuse rather than forget.
    if (this.seen.has(sig) || this.seen.size >= SLACK_SEEN_MAX) return false;
    this.seen.set(sig, (Number(ts) + SLACK_MAX_AGE_SEC) * 1000 + 1000);
    return true;
  }

  refusal() {
    const ch = this.config.channel;
    const where = !ch ? 'its configured channel (none is set yet)' : ch.startsWith('#') ? ch : /^[CG]/.test(ch) ? `<#${ch}>` : 'its configured conversation';
    return `This monitor only takes commands in ${where}.`;
  }

  /** Run `make` and post what it returns to the request's response_url. Never throws. */
  async later(responseUrl, make) {
    try {
      await this.n.slackRespond(responseUrl, await make());
    } catch (e) {
      this.log.warn(`[slack] ${errMsg(e)}`);
    }
  }

  /**
   * Slash command (the form fields Slack posts). Returns the JSON to answer with right away:
   * Slack waits 3 seconds at most, so a full check is answered later.
   */
  command(form) {
    const say = (text, everyone = false) => ({ response_type: everyone ? 'in_channel' : 'ephemeral', text });
    if (!slackChannelMatches(this.config.channel, form.channel_id, form.channel_name)) return say(this.refusal());
    const words = String(form.text || '').trim().toLowerCase().split(/\s+/);
    const who = /^[UW][A-Z0-9]{2,20}$/.test(form.user_id) ? ` (<@${form.user_id}>)` : '';
    const slash = /^\/[\w-]{1,32}$/.test(form.command) ? form.command : '/beldex';
    switch (words[0] || 'status') {
      case 'status': return say(this.h.status());
      case 'alerts': return say(this.h.alerts());
      // Changes are answered in the channel, so the team sees who did what.
      case 'ack': return say(this.h.ackAll() + who, true);
      case 'pause': return say(this.h.pause(Number(words[1]) || 60) + who, true);
      case 'resume': return say(this.h.resume() + who, true);
      case 'check':
        this.later(form.response_url, async () => {
          try {
            await this.h.checkNow();
            return { ...say(this.h.status()), replace_original: true };
          } catch (e) {
            this.log.warn(`[slack] check failed: ${errMsg(e)}`);
            return { ...say('The check run failed — see the monitor log.'), replace_original: true };
          }
        });
        return say('⏳ Running all checks…');
      default: return say(`${this.h.help((c) => `\`${slash} ${c}\``)}\n\`${slash} help\` — this list`);
    }
  }

  /**
   * A button on one of our messages (the decoded `payload`). The answer goes to the
   * response_url: the message loses its buttons and says who did what.
   */
  action(p) {
    const act = p && p.type === 'block_actions' && Array.isArray(p.actions) ? p.actions[0] : null;
    if (!act || !['ack', 'snooze'].includes(act.action_id)) return; // "Open monitor" is a plain link
    if (!slackChannelMatches(this.config.channel, p.channel?.id, p.channel?.name)) {
      this.later(p.response_url, () => ({ response_type: 'ephemeral', replace_original: false, text: this.refusal() }));
      return;
    }
    const snoozeMin = act.action_id === 'snooze' ? 60 : 0;
    const ok = this.h.ack(String(act.value || ''), snoozeMin);
    const who = /^[UW][A-Z0-9]{2,20}$/.test(p.user?.id) ? `<@${p.user.id}>` : 'someone';
    const note = !ok ? 'ℹ️ This alert is no longer open' : snoozeMin ? `😴 Snoozed for 1 h by ${who}` : `✅ Acknowledged by ${who}`;
    const blocks = (Array.isArray(p.message?.blocks) ? p.message.blocks : [])
      .filter((b) => b && typeof b === 'object')
      .map((b) => (b.type === 'actions' ? { ...b, elements: (Array.isArray(b.elements) ? b.elements : []).filter((e) => !['ack', 'snooze'].includes(e?.action_id)) } : b))
      .filter((b) => b.type !== 'actions' || b.elements.length)
      .slice(0, 48);
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: note }] });
    this.later(p.response_url, () => ({ replace_original: true, text: typeof p.message?.text === 'string' ? p.message.text : note, blocks }));
  }
}

export { escHtml, escMrkdwn };
