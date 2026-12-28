import { randomToken } from './util.js';

/**
 * Incremental dashboard state.
 *
 * Every top-level section and every target gets the revision at which its JSON last
 * changed. A client sends the cursor from its previous answer and receives only what
 * changed since; an unknown cursor (first load, monitor restarted) gets everything.
 */
export class StateDelta {
  constructor() {
    this.epoch = randomToken(6);
    this.rev = 0;
    this.sections = new Map(); // key -> { json, rev }
    this.targets = new Map();
  }

  update(map, entries) {
    const next = this.rev + 1;
    let changed = false;
    const seen = new Set();
    for (const [key, value] of entries) {
      seen.add(key);
      const json = JSON.stringify(value ?? null);
      const cur = map.get(key);
      if (cur && cur.json === json) continue;
      map.set(key, { json, rev: next });
      changed = true;
    }
    for (const key of map.keys()) if (!seen.has(key)) { map.delete(key); changed = true; }
    return changed;
  }

  /** Answer for a client at `cursor`, as a JSON string. */
  render(snapshot, cursor) {
    const { targets, now, ...sections } = snapshot;
    const a = this.update(this.sections, Object.entries(sections));
    const b = this.update(this.targets, targets.map((t) => [t.id, t]));
    if (a || b) this.rev++;
    const [epoch, rev] = String(cursor || '').split('.');
    const full = epoch !== this.epoch || !/^\d+$/.test(rev || '') || Number(rev) > this.rev;
    const since = full ? -1 : Number(rev);
    const pick = (map) => [...map].filter(([, v]) => v.rev > since).map(([k, v]) => `${JSON.stringify(k)}:${v.json}`).join(',');
    return `{"cursor":"${this.epoch}.${this.rev}","full":${full},"now":${now},"sections":{${pick(this.sections)}},`
      + `"targets":{${pick(this.targets)}},"order":${JSON.stringify(targets.map((t) => t.id))}}`;
  }
}
