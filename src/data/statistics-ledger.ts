import {type MobileRecord, mobileTime} from './mobile-journal';
import {diffArrays} from 'diff';
interface WordState { day: string; ids: number[]; earned: number[]; }
interface Measurement {
  hash: string; count: number; legacyHash?: string; editorHash?: string; counterHash?: string;
  words?: () => {tokens: string[]; template: number};
}
export interface CountSnapshot { hash: string; count: number; time: number; words?: WordState; }
export interface CountTransition {id: string; path: string; from: string; to: string; before: number; after: number; start: number; time: number; day: string; basis: string; delta?: number; editorFrom?: string; editorTo?: string;}
export interface LedgerState {
  schema: 1;
  additionsFrom?: number;
  syncFromDay?: string;
  netFrom?: number;
  wordsFromDay?: string;
  ampersandsFromDay?: string;
  counterSyncFromDay?: string;
  counterHashes?: Record<string, string>;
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

// Unedited notes need a comparison baseline in memory only. Persist positions
// and token fingerprints for active writing, never the note text.
const baselines = new WeakMap<CountSnapshot, WordState>();
function wordId(token: string) {
  let h = 2166136261;
  for (let i = 0; i < token.length; i++) h = Math.imul(h ^ token.charCodeAt(i), 16777619);
  return h >>> 0;
}
function trackWords(value: Measurement, day: string, prior?: WordState, oldCount = 0) {
  const {tokens, template} = value.words!();
  const ids = tokens.map(wordId);
  const owned = new Set(prior?.day === day ? prior.earned : []);
  const earned: number[] = [];
  // A single save can contain several independent insertions and deletions.
  // Limit the diff cost for a wholesale document replacement.
  const parts = prior && diffArrays(prior.ids, ids, {maxEditLength: 1000});
  if (parts) {
    let before = 0, after = 0, replaced = 0;
    for (const part of parts) {
      if (part.removed) {
        replaced = part.count;
        before += part.count;
        continue;
      }
      for (let i = 0; i < part.count; i++) {
        // Backspacing through part of an old word is not a new word.
        const credit = part.added
          ? i >= replaced || owned.has(before - replaced + i)
          : owned.has(before + i);
        if (after + i >= template && credit) earned.push(after + i);
      }
      after += part.count;
      if (!part.added) before += part.count;
      replaced = 0;
    }
  } else {
    const start = Math.max(template, Math.min(ids.length, oldCount - owned.size));
    for (let i = start; i < ids.length; i++) earned.push(i);
  }
  return {words: {day, ids, earned}, delta: earned.length - owned.size};
}

export class StatisticsLedger {
  constructor(public state: LedgerState, private measure: (text: string) => Measurement) {}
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
    // Retain the equivalence after the editor advances to another version.
    // Older observations have only raw fingerprints, not the original text.
    if (value.counterHash) {
      const hashes = this.state.counterHashes ??= {};
      hashes[value.hash] = value.counterHash;
      if (value.editorHash) hashes[value.editorHash] = value.counterHash;
    }
    if (!value.legacyHash) return value;
    // Rebase only exact known versions that included a generated report.
    // A new tokenizer must not itself look like an edit or rewrite old days.
    const snapshot = this.state.snapshots[path];
    if (snapshot?.hash === value.legacyHash) {
      snapshot.hash = value.hash;
      snapshot.count = value.count;
      delete snapshot.words;
      baselines.delete(snapshot);
    }
    for (const t of [...this.state.observations, ...Object.values(this.state.mobile)]) {
      if (t.path !== path || t.day < (this.state.syncFromDay ?? '')) continue;
      if (t.from === value.legacyHash) { t.from = value.hash; t.before = value.count; delete t.delta; }
      if (t.to === value.legacyHash) { t.to = value.hash; t.after = value.count; delete t.delta; }
    }
    return value;
  }
  observe(path: string, text: string, time: number, basis: string, legacy?: number): void {
    const current = this.measureVersion(path, text), old = this.state.snapshots[path];
    const day = localDay(time);
    if (old && !baselines.has(old) && current.words) {
      // An unchanged pre-upgrade note can now have extra tokens. Shift the
      // existing credits without treating its ampersands as new writing.
      if (old.hash === current.hash && old.count < current.count) {
        const {tokens} = current.words();
        const positions = tokens.flatMap((token, i) => token === '&' ? [] : [i]);
        if (positions.length === old.count) {
          if (old.words) {
            old.words.earned = old.words.earned.map(i => positions[i]);
            old.words.ids = tokens.map(wordId);
          }
          old.count = current.count;
        }
      }
      // A generated counter can refresh before the initial scan. Reconcile
      // pre-upgrade events even if the snapshot fingerprint already changed.
      const upgrade = localDay(old.time) === this.state.wordsFromDay && old.count === current.count &&
        this.state.observations.some(t => t.day === this.state.wordsFromDay && t.path === path && t.delta === undefined);
      if (upgrade || (!old.words && (old.hash === current.hash || old.hash === current.editorHash))) {
        this.seedWords(path, old, current);
      }
      if (old.words) baselines.set(old, old.words);
    }
    if (old?.hash === current.hash) return;
    const prior = old && (old.words ?? baselines.get(old));
    const snapshot: CountSnapshot = {hash: current.hash, count: current.count, time};
    if (old || legacy !== undefined) {
      const before = old?.count ?? legacy!;
      const tracked = current.words && day >= (this.state.wordsFromDay ?? '')
        ? trackWords(current, day, prior, before) : undefined;
      if (tracked) {
        snapshot.words = tracked.words;
        baselines.set(snapshot, tracked.words);
      }
      this.state.observations.push({id: 'desktop-' + Date.now() + '-' + Math.random().toString(36).slice(2), path,
        from: old?.hash ?? '', to: current.hash, before, after: current.count, start: old?.time ?? 0,
        time, day, basis, delta: tracked?.delta});
    }
    if (!snapshot.words && current.words) baselines.set(snapshot, trackWords(current, day, undefined, current.count).words);
    this.state.snapshots[path] = snapshot;
  }
  private seedWords(path: string, snapshot: CountSnapshot, current: Measurement) {
    const day = localDay(snapshot.time);
    const events = day === this.state.wordsFromDay
      ? this.state.observations.filter(t => t.day === day && t.path === path) : [];
    const created = events.length > 0 && events[0].before === 0;
    const tracked = trackWords(current, day, undefined, events[0]?.before ?? current.count);
    if (!events.length) {
      baselines.set(snapshot, tracked.words);
      return;
    }
    // On upgrade a newly generated note may already have been counted in
    // stages. Only correct a confirmed template with no manual override.
    if (created && tracked.delta < current.count && !(day in this.state.manual)) {
      for (const event of events) event.delta = 0;
      events[events.length - 1].delta = tracked.delta;
    }
    snapshot.words = tracked.words;
  }
  import(records: MobileRecord[], include: (path: string) => boolean): void {
    const versions = new Map<string, {hash: string; words: WordState}>();
    for (const r of records) {
      if (r.kind !== 'edit' || !include(r.path)) continue;
      // Keep already imported days on the tokenizer that recorded them.
      if (this.state.mobile[r.id] && r.day < (this.state.ampersandsFromDay ?? this.state.syncFromDay ?? '')) continue;
      const before = this.measureVersion(r.path, r.previousContent!), after = this.measureVersion(r.path, r.content);
      let delta: number | undefined;
      if (before.words && after.words && r.day >= (this.state.wordsFromDay ?? '')) {
        const previous = versions.get(r.path);
        const prior = previous?.hash === before.hash ? previous.words
          : trackWords(before, r.day, undefined, before.count).words;
        const tracked = trackWords(after, r.day, prior, before.count);
        versions.set(r.path, {hash: after.hash, words: tracked.words});
        delta = tracked.delta;
      }
      this.state.mobile[r.id] = {id: r.id, path: r.path, from: before.hash, to: after.hash,
        before: before.count, after: after.count, start: 0, time: mobileTime(r), day: r.day, basis: 'android-' + r.basis, delta,
        editorFrom: delta === undefined ? undefined : before.editorHash,
        editorTo: delta === undefined ? undefined : after.editorHash};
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
      const hashes = this.state.counterSyncFromDay && m.day >= this.state.counterSyncFromDay
        ? this.state.counterHashes : undefined;
      const sameVersion = (a: string, b: string) => a === b ||
        (hashes?.[a] !== undefined && hashes[a] === hashes[b]);
      for (let end = events.length - 1; end >= 0; end--) {
        const last = events[end];
        // Phone file times can lag the editor by more than one scan. Only
        // allow that lag for exact content chains, starting on the upgrade day.
        const lag = m.time - last.time;
        const maxLag = netDay && m.day >= netDay ? 60_000 : 5000;
        // The editor uses LF even when the phone saves CRLF.
        if (lag < -5000 || lag > maxLag || (!sameVersion(last.to, m.to) && last.to !== m.editorTo)) continue;
        let hash = last.to;
        for (let i = end; i >= 0; i--) {
          const t = events[i];
          if (t.day !== m.day || (t.basis !== 'desktop-observed' && t.delta === undefined) || t.to !== hash) break;
          hash = t.from;
          if (sameVersion(hash, m.from) || hash === m.editorFrom || (!hash && !t.before && m.from === fingerprint(''))) return false;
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
    const change = (t: CountTransition) => t.delta ?? (t.after - t.before);
    for (const t of mobile) add(t, change(t));
    for (const t of this.state.observations) {
      // Replace even a partially delivered phone chain's overlapping desktop estimate.
      // Immutable event IDs make late, duplicate and out-of-order imports repeatable.
      const candidates = mobile.filter(m => m.path === t.path && m.time >= t.start - 5000 && m.time <= t.time + 5000)
        .sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
      const used = new Set<string>(); let matched = 0, from = t.from, count = t.before;
      for (const m of candidates) if (!used.has(m.id) && (from ? m.from === from : m.before === count)) {
        used.add(m.id); matched += change(m); from = m.to; count = m.after; if (from === t.to) break;
      }
      let to = t.to;
      for (const m of [...candidates].reverse()) if (!used.has(m.id) && m.to === to) {
        used.add(m.id); matched += change(m); to = m.from; if (to === t.from) break;
      }
      add(t, change(t) - matched);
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
