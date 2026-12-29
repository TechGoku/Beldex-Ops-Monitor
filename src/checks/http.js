import { httpRequest, errMsg, redactUrl } from '../util.js';

const MAX_REDIRECTS = 5;

// The live explorer renders `Height: <span class="topbar-price">5998462</span>`;
// the repo template renders `<span class="bel-number">{{info.height}}</span>`.
// A tag is read for at most 300 characters: the page comes from someone else's server, and
// a pattern that looks for the end of a tag across the whole page takes hours on a page
// made of unfinished ones (the check runs on the same thread as everything else).
const HEIGHT_PATTERNS = [
  /Height:\s*<span[^>]{0,300}>\s*([\d,]{4,})\s*</i,
  /<label>\s*Height\s*<\/label>[\s\S]{0,80}?bel-number[^>]{0,300}>\s*([\d,]{4,})/i,
  /"height"\s*:\s*(\d{4,})/,
  /\bheight\b[^0-9<]{0,30}(?:<[^>]{1,300}>\s*){0,3}([\d,]{5,})/i,
];
/** Explorers show the height at the top of the page; nothing after this much of it is looked at. */
export const HEIGHT_SCAN_CHARS = 512 * 1024;

export function extractHeight(html, customRegex) {
  const patterns = [];
  if (customRegex) {
    try { patterns.push(new RegExp(customRegex, 'i')); } catch { /* ignored: invalid custom regex */ }
  }
  patterns.push(...HEIGHT_PATTERNS);
  html = String(html ?? '').slice(0, HEIGHT_SCAN_CHARS);
  for (const re of patterns) {
    const m = re.exec(html);
    if (m && m[1]) {
      const n = Number.parseInt(m[1].replace(/,/g, ''), 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return null;
}

function certProblems(cert, th, now) {
  if (!cert || !cert.validTo) return [];
  const days = (Date.parse(cert.validTo) - now) / 86400000;
  if (!Number.isFinite(days)) return [];
  if (days <= th.certCritDays) return [{ key: 'cert', severity: 'crit', message: `TLS certificate expires in ${Math.max(0, days).toFixed(1)} days (${cert.validTo})` }];
  if (days <= th.certWarnDays) return [{ key: 'cert', severity: 'warn', message: `TLS certificate expires in ${days.toFixed(0)} days` }];
  return [];
}

/**
 * Generic HTTP(S) check; explorers additionally compare their displayed height.
 * Redirects are followed (status, content, height and certificate are those of the page
 * they lead to) unless a 3xx is exactly what the admin expects. A redirect that leads a
 * target on the internet to a private address is a problem of its own, not followed.
 */
export async function checkHttp(target, ctx) {
  const th = ctx.th;
  const isExplorer = target.type === 'explorer';
  const expected = Number(target.expectStatus) || null;
  const follow = !(expected >= 300 && expected < 400);
  let res;
  try {
    // ctx.lookup / ctx.isPrivate: tests only (DNS, and which addresses count as private).
    res = await httpRequest(target.url, {
      timeoutMs: 15000, insecure: !!target.insecure, maxRedirects: follow ? MAX_REDIRECTS : 0,
      ...(ctx.lookup ? { lookup: ctx.lookup } : {}), ...(ctx.isPrivate ? { isPrivate: ctx.isPrivate } : {}),
    });
  } catch (e) {
    if (e.redirect) {
      return {
        scope: 'full',
        problems: [{ key: 'redirect', severity: 'crit', message: e.message }],
        events: [],
        data: { error: e.message },
        summary: /loop/i.test(e.message) ? 'Redirect loop' : /private address/i.test(e.message) ? 'Redirect to a private address' : 'Bad redirect',
      };
    }
    return {
      scope: 'full',
      problems: [{ key: 'unreachable', severity: 'crit', message: `Not reachable — ${errMsg(e)}` }],
      events: [],
      data: { error: errMsg(e) },
      summary: 'Unreachable',
    };
  }

  const problems = [];
  // The address may carry credentials and viewers see this: keep them out.
  const data = { status: res.status, ms: res.ms, cert: res.cert, redirects: res.redirects, finalUrl: redactUrl(res.url) };
  const okStatus = expected ? res.status === expected : res.status >= 200 && res.status < 400;
  if (!okStatus) {
    problems.push({ key: 'status', severity: 'crit', message: `HTTP ${res.status}${expected ? ` (expected ${expected})` : ''}` });
  }
  if (res.ms > th.httpLatencyWarnMs) {
    problems.push({ key: 'slow', severity: 'warn', message: `Slow response: ${res.ms} ms` });
  }
  if (target.contains && !res.body.includes(target.contains)) {
    problems.push({ key: 'content', severity: 'crit', message: `Response does not contain "${target.contains}"` });
  }
  if (res.cert) {
    data.certDaysLeft = Math.floor((Date.parse(res.cert.validTo) - ctx.now) / 86400000);
    problems.push(...certProblems(res.cert, th, ctx.now));
  }

  let summary = `HTTP ${res.status} · ${res.ms} ms`;
  if (res.redirects) summary += ` · ${res.redirects} redirect${res.redirects > 1 ? 's' : ''}`;
  if (isExplorer && okStatus) {
    const h = extractHeight(res.body, target.heightRegex);
    data.height = h;
    if (h == null) {
      problems.push({ key: 'height-parse', severity: 'warn', message: 'Could not read the chain height from the explorer page' });
    } else if (ctx.refHeight) {
      const lag = Math.max(0, ctx.refHeight - h);
      data.lag = lag;
      if (lag >= th.explorerLagCrit) problems.push({ key: 'lag', severity: 'crit', message: `Explorer is ${lag} blocks behind the network (${h} vs ${ctx.refHeight})` });
      else if (lag >= th.explorerLagWarn) problems.push({ key: 'lag', severity: 'warn', message: `Explorer is ${lag} blocks behind the network` });
      summary = `Height ${h.toLocaleString()} · ${lag === 0 ? 'synced' : `${lag} behind`} · ${res.ms} ms`;
    } else {
      summary = `Height ${h.toLocaleString()} · ${res.ms} ms`;
    }
  }
  return { scope: 'full', problems, events: [], data, summary };
}
