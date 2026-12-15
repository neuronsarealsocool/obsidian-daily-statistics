import {type MobileRecord, mobileTime} from './mobile-journal';
export interface CountSnapshot { hash: string; count: number; time: number; }
export interface CountTransition {id: string; path: string; from: string; to: string; before: number; after: number; start: number; time: number; day: string; basis: string;}
export interface LedgerState {
  schema: 1;
  additionsFrom?: number;
  syncFromDay?: string;
  netFrom?: number;
  base: Record<string, number>;
  manual: Record<string, number>;
  manualAt?: Record<string, number>;
  snapshots: Record<string, CountSnapshot>;
  observations: CountTransition[];
  mobile: Record<string, CountTransition>;
}
// A stable content fingerprint for matching observed transitions, never a security boundary.
export function fingerprint(text: string): string {
  let a = 2166136261, b = 2246822507;
  for (let i = 0; i < text.length; i++) {a = Math.imul(a ^ text.charCodeAt(i), 16777619); b = Math.imul(b ^ text.charCodeAt(i), 3266489909);}
  return text.length + ':' + (a >>> 0).toString(16) + ':' + (b >>> 0).toString(16);
}
export function localDay(time: number): string {
  const d = new Date(time), pad = (n: number) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}
export class StatisticsLedger {
  constructor(public state: LedgerState, private measure: (text: string) => {hash: string; count: number; legacyHash?: string}) {}
  static create(base: Record<string, number>): LedgerState {return {schema: 1, base: {...base}, manual: {}, snapshots: {}, observations: [], mobile: {}};}
  restoreMissingDays(history: Record<string, number>): void {
    const totals = this.totals();
    for (const [day, count] of Object.entries(history)) {
      if (!(day in totals) && /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(count)) {
        this.state.base[day] = count;
      }
    }
  }
  private measureVersion(path: string, text: string) {
    const value = this.measure(text);
    if (!value.legacyHash) return value;
    // Rebase only exact known versions that included a generated report.
    // A new tokenizer must not itself look like an edit or rewrite old days.
    const snapshot = this.state.snapshots[path];
    if (snapshot?.hash === value.legacyHash) {
      snapshot.hash = value.hash;
      snapshot.count = value.count;
    }
    for (const t of [...this.state.observations, ...Object.values(this.state.mobile)]) {
      if (t.path !== path || t.day < (this.state.syncFromDay ?? '')) continue;
      if (t.from === value.legacyHash) { t.from = value.hash; t.before = value.count; }
      if (t.to === value.legacyHash) { t.to = value.hash; t.after = value.count; }
    }
    return value;
  }
  observe(path: string, text: string, time: number, basis: string, legacy?: number): void {
    const current = this.measureVersion(path, text), old = this.state.snapshots[path];
    if (old?.hash === current.hash) return;
    if (old || legacy !== undefined) {
      const before = old?.count ?? legacy!;
      this.state.observations.push({id: 'desktop-' + Date.now() + '-' + Math.random().toString(36).slice(2), path,
        from: old?.hash ?? '', to: current.hash, before, after: current.count, start: old?.time ?? 0,
        time, day: localDay(time), basis});
    }
    this.state.snapshots[path] = {hash: current.hash, count: current.count, time};
  }
  import(records: MobileRecord[], include: (path: string) => boolean): void {
    for (const r of records) {
      if (r.kind !== 'edit' || !include(r.path)) continue;
      if (this.state.mobile[r.id] && r.day < (this.state.syncFromDay ?? '')) continue;
      const before = this.measureVersion(r.path, r.previousContent!), after = this.measureVersion(r.path, r.content);
      this.state.mobile[r.id] = {id: r.id, path: r.path, from: before.hash, to: after.hash,
        before: before.count, after: after.count, start: 0, time: mobileTime(r), day: r.day, basis: 'android-' + r.basis};
    }
  }
  private unmatchedMobile() {
    // A phone can sync one save covering many editor events. Match both ends
    // of a continuous typing sequence and keep the finer desktop additions.
    const byPath = new Map<string, CountTransition[]>();
    const netDay = this.state.netFrom === undefined ? undefined : localDay(this.state.netFrom);
    for (const t of this.state.observations) {
      if (t.day < (this.state.syncFromDay ?? '')) continue;
      const events = byPath.get(t.path) ?? [];
      events.push(t);
      byPath.set(t.path, events);
    }
    return Object.values(this.state.mobile).filter(m => {
      const events = byPath.get(m.path);
      if (!events || m.basis !== 'android-file-mtime') return true;
      for (let end = events.length - 1; end >= 0; end--) {
        const last = events[end];
        // Phone file times can lag the editor by more than one scan. Only
        // allow that lag for exact content chains, starting on the upgrade day.
        const lag = m.time - last.time;
        const maxLag = netDay && m.day >= netDay ? 60_000 : 5000;
        if (last.to !== m.to || lag < -5000 || lag > maxLag) continue;
        let hash = m.to;
        for (let i = end; i >= 0; i--) {
          const t = events[i];
          if (t.day !== m.day || t.basis !== 'desktop-observed' || t.to !== hash) break;
          hash = t.from;
          if (hash === m.from || (!hash && !t.before && m.from === fingerprint(''))) return false;
        }
      }
      return true;
    });
  }
  setDayCount(day: string, value: number) {
    const unadjusted = this.totals(day)[day] ?? 0;
    this.state.manual[day] = value - unadjusted;
    (this.state.manualAt ??= {})[day] = Date.now();
  }
  totals(ignoreManualDay?: string): Record<string, number> {
    const contributions = new Map<string, number>(), additions = new Map<string, number>(), mobile = this.unmatchedMobile();
    const changes: {day: string; time: number; key?: string; delta: number}[] = [];
    const add = (t: CountTransition, delta: number) => {
      const key = t.day + '\u0000' + t.path;
      if (this.state.netFrom !== undefined && t.time >= this.state.netFrom) {
        changes.push({day: t.day, time: t.time, key, delta});
        return;
      }
      const forward = this.state.additionsFrom !== undefined && t.time > this.state.additionsFrom;
      const target = forward ? additions : contributions;
      target.set(key, (target.get(key) ?? 0) + (forward ? Math.max(0, delta) : delta));
    };
    for (const t of mobile) add(t, t.after - t.before);
    for (const t of this.state.observations) {
      // Replace even a partially delivered phone chain's overlapping desktop estimate.
      // Immutable event IDs make late, duplicate and out-of-order imports repeatable.
      const candidates = mobile.filter(m => m.path === t.path && m.time >= t.start - 5000 && m.time <= t.time + 5000)
        .sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
      const used = new Set<string>(); let matched = 0, from = t.from, count = t.before;
      for (const m of candidates) if (!used.has(m.id) && (from ? m.from === from : m.before === count)) {
        used.add(m.id); matched += m.after - m.before; from = m.to; count = m.after; if (from === t.to) break;
      }
      let to = t.to;
      for (const m of [...candidates].reverse()) if (!used.has(m.id) && m.to === to) {
        used.add(m.id); matched += m.after - m.before; to = m.from; if (to === t.from) break;
      }
      add(t, t.after - t.before - matched);
    }
    const result = {...this.state.base};
    for (const [key, delta] of contributions) {const day = key.split('\u0000')[0]; result[day] = (result[day] ?? 0) + Math.max(0, delta);}
    for (const [key, delta] of additions) {const day = key.split('\u0000')[0]; result[day] = (result[day] ?? 0) + delta;}
    for (const [day, delta] of Object.entries(this.state.manual)) {
      if (day === ignoreManualDay) continue;
      const time = this.state.manualAt?.[day];
      if (time === undefined) result[day] = (result[day] ?? 0) + delta;
      else changes.push({day, time, delta});
    }
    // Mobile edits can arrive out of order. Debit only what this note earned
    // today, and never leave a negative balance after a deletion or reset.
    for (const change of changes.sort((a, b) => a.time - b.time)) {
      const {day, key} = change;
      let delta = change.delta;
      if (key !== undefined) {
        const balance = additions.get(key) ?? 0;
        delta = Math.max(-balance, delta);
        additions.set(key, balance + delta);
      }
      result[day] = Math.max(0, (result[day] ?? 0) + delta);
    }
    return result;
  }
}
