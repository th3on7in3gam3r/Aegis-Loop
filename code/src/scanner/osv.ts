import type { Severity } from '../types.js';

export interface OsvVuln {
  id: string;
  summary: string;
  severity: Severity;
  fixedVersion?: string;
}

export interface OsvResult {
  /** Keyed by `name@version`, worst first. */
  vulns: Map<string, OsvVuln[]>;
  /** Why the answer is not complete. Empty when every package was checked. */
  problems: string[];
}

interface OsvRecord {
  id: string;
  summary?: string;
  withdrawn?: string;
  database_specific?: { severity?: string };
  affected?: Array<{
    package?: { name?: string; ecosystem?: string };
    ranges?: Array<{ type: string; events?: Array<{ introduced?: string; fixed?: string }> }>;
  }>;
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const API = 'https://api.osv.dev/v1';
const BATCH = 1000;
const MAX_DETAILS = 400;
const RANK: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };

/** Records rarely change; one scan's lookups serve the next. */
const cache = new Map<string, { at: number; record: OsvRecord }>();
const CACHE_MS = 6 * 60 * 60_000;

export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre] = v.replace(/^v/, '').split('+')[0].split(/-(.*)/s);
    return { nums: core.split('.').map((n) => Number(n) || 0), pre };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d) return d;
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre.localeCompare(y.pre, undefined, { numeric: true });
}

function severityOf(record: OsvRecord): Severity {
  // MAL- records are packages published to do harm.
  if (record.id.startsWith('MAL-')) return 'critical';
  switch (record.database_specific?.severity?.toUpperCase()) {
    case 'CRITICAL':
      return 'critical';
    case 'LOW':
      return 'info';
    default:
      // HIGH, MODERATE, and anything unrated: unknown is not the same as harmless.
      return 'warning';
  }
}

/** The fix for the release line `version` is on, not the first fix ever published. */
function fixFor(record: OsvRecord, name: string, version: string): string | undefined {
  const fixes: string[] = [];
  for (const affected of record.affected ?? []) {
    if (affected.package?.name !== name) continue;
    for (const range of affected.ranges ?? []) {
      if (range.type === 'GIT') continue;
      let introduced: string | undefined;
      for (const event of range.events ?? []) {
        if (event.introduced !== undefined) introduced = event.introduced;
        if (event.fixed && introduced !== undefined) {
          if (compareVersions(version, introduced) >= 0 && compareVersions(version, event.fixed) < 0) fixes.push(event.fixed);
          introduced = undefined;
        }
      }
    }
  }
  return fixes.sort(compareVersions)[0];
}

/**
 * Looks packages up in OSV. The batch endpoint answers with IDs only, so each
 * vulnerability is then fetched by itself for its severity and fix.
 */
export async function queryOsv(
  packages: Array<{ name: string; version: string }>,
  fetchImpl: FetchLike = (url, init) => fetch(url, init)
): Promise<OsvResult> {
  const vulns = new Map<string, OsvVuln[]>();
  const problems = new Set<string>();
  const ids = new Map<string, Set<string>>();

  const unique = [...new Map(packages.map((p) => [`${p.name}@${p.version}`, p])).values()];
  let pending = unique.map((p) => ({ package: { name: p.name, ecosystem: 'npm' }, version: p.version, page_token: undefined as string | undefined }));

  try {
    for (let round = 0; pending.length && round < 20; round++) {
      const batch = pending.slice(0, BATCH);
      pending = pending.slice(BATCH);
      const res = await fetchImpl(`${API}/querybatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ queries: batch }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { results?: Array<{ vulns?: Array<{ id: string }>; next_page_token?: string }> };
      if (data.results?.length !== batch.length) throw new Error('unexpected answer');
      data.results.forEach((entry, i) => {
        const key = `${batch[i].package.name}@${batch[i].version}`;
        for (const v of entry.vulns ?? []) ids.set(key, (ids.get(key) ?? new Set()).add(v.id));
        if (entry.next_page_token) pending.push({ ...batch[i], page_token: entry.next_page_token });
      });
    }
    if (pending.length) problems.add('Too many dependencies to check them all.');
  } catch (err) {
    problems.add(`Dependencies could not be checked: the vulnerability database did not answer (${reason(err)}).`);
  }

  const wanted = [...new Set([...ids.values()].flatMap((s) => [...s]))];
  if (wanted.length > MAX_DETAILS) problems.add('Too many known vulnerabilities to look up every one.');
  const records = new Map<string, OsvRecord>();
  const queue = wanted.slice(0, MAX_DETAILS);
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (let id = queue.shift(); id; id = queue.shift()) {
        const hit = cache.get(id);
        if (hit && Date.now() - hit.at < CACHE_MS) {
          records.set(id, hit.record);
          continue;
        }
        try {
          const res = await fetchImpl(`${API}/vulns/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(15_000) });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const record = (await res.json()) as OsvRecord;
          if (cache.size > 5000) cache.clear();
          cache.set(id, { at: Date.now(), record });
          records.set(id, record);
        } catch {
          problems.add('Details for some vulnerabilities could not be loaded, so their severity may be too low.');
        }
      }
    })
  );

  for (const pkg of unique) {
    const key = `${pkg.name}@${pkg.version}`;
    const found: OsvVuln[] = [];
    for (const id of ids.get(key) ?? []) {
      const record = records.get(id);
      if (record?.withdrawn) continue;
      found.push({
        id,
        summary: record?.summary ?? 'Known vulnerability',
        severity: record ? severityOf(record) : 'warning',
        fixedVersion: record && fixFor(record, pkg.name, pkg.version),
      });
    }
    if (found.length) vulns.set(key, found.sort((a, b) => RANK[a.severity] - RANK[b.severity]));
  }

  return { vulns, problems: [...problems] };
}

function reason(err: unknown): string {
  if (!(err instanceof Error)) return 'unknown error';
  return err.name === 'TimeoutError' ? 'timed out' : err.message;
}

export function __clearOsvCacheForTests(): void {
  cache.clear();
}
