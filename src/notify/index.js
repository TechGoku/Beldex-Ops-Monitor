import webpush from 'web-push';
import { httpRequest, httpDeliver, errMsg, sha256, SEV } from '../util.js';

const ICON = { crit: '🔴', warn: '🟠', info: '🔵', ok: '🟢' };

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

export class Notifier {
  constructor(store, { publicUrl = '', vapidSubject = 'mailto:admin@localhost', log = console, pushAgent = null, telegramBase = 'https://api.telegram.org' } = {}) {
    this.store = store;
    this.telegramBase = telegramBase;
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

  async sendWebhook(msg) {
    const c = this.settings.webhook;
    if (!c.url) throw new Error('Webhook URL not set');
    const link = this.absUrl(msg.url);
    const line = `${ICON[msg.severity] || ''} **${msg.title}**\n${msg.body || ''}${link ? `\n${link}` : ''}`;
    let body;
    if (c.format === 'discord') body = { content: line.slice(0, 1900) };
    else if (c.format === 'slack') body = { text: line.replace(/\*\*/g, '*') };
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
      return await this.reply('<b>Beldex Ops Monitor</b>\n/status — overview\n/alerts — open alerts\n/ack — acknowledge all\n/pause [min] — pause notifications\n/resume — resume\n/check — run checks now');
    } catch (e) {
      this.log.warn(`[telegram] command failed: ${errMsg(e)}`);
    }
  }
}

export { escHtml };
