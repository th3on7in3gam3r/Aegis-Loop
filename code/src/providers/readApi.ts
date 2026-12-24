import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import { redactSnippet } from '../scanner/rules/secrets.js';
import type { Finding, ScanResult } from '../types.js';

/**
 * Read-only API for the owner's own server (Forqora), so it can show scan
 * results. Server to server only, with its own key. It never returns code,
 * and nothing can be started, changed or deleted through it.
 */

export type ReadApiOptions = {
  token: string;
  /** Scan owners as stored in `ScanResult.userLogin`: "login" (GitHub) or "forgejo:login". */
  owners: string[];
  /** Keys with other powers. The read key must not equal any of them. */
  otherSecrets: string[];
  listScans: () => ScanResult[];
  /** False when scans live only on this server's disk and vanish on restart. */
  persistent: () => boolean;
};

const MIN_TOKEN_LENGTH = 32;
const MAX_FINDINGS = 200;
const HISTORY = 20;
const DEMO_REPOS = new Set(['aegis-loop/sample-app', 'aegis-loop/cloud-demo']);
const MODULES = ['code', 'cloud'] as const;
type Module = (typeof MODULES)[number];

const when = (s: ScanResult) => new Date(s.completedAt ?? s.startedAt).getTime() || 0;
const moduleOf = (s: ScanResult) => s.module ?? 'code';

export function parseOwners(raw: string | undefined): string[] {
  return [...new Set((raw ?? '').split(/[,\s]+/).map((o) => o.trim().toLowerCase()).filter(Boolean))];
}

export function readTokenValid(header: string | undefined, opts: Pick<ReadApiOptions, 'token' | 'otherSecrets'>): boolean {
  if (opts.token.length < MIN_TOKEN_LENGTH || opts.otherSecrets.includes(opts.token)) return false;
  const given = /^Bearer\s+(.+)$/i.exec(header ?? '')?.[1].trim();
  if (!given) return false;
  const sha = (v: string) => createHash('sha256').update(v).digest();
  return timingSafeEqual(sha(given), sha(opts.token));
}

/** Which Git server a scan came from. The owner prefix settles it for older scans. */
export function providerOf(scan: ScanResult): string {
  if (scan.provider) return scan.provider;
  const owner = scan.userLogin ?? '';
  return owner.includes(':') ? owner.slice(0, owner.indexOf(':')) : 'github';
}

/** Scans that belong to the configured owners, without the built-in demos. */
export function visibleScans(scans: ScanResult[], owners: string[]): ScanResult[] {
  const allowed = new Set(owners);
  return scans.filter(
    (s) =>
      Boolean(s.userLogin) &&
      allowed.has(s.userLogin!.toLowerCase()) &&
      !DEMO_REPOS.has(s.repo) &&
      (MODULES as readonly string[]).includes(moduleOf(s))
  );
}

/**
 * The scan that best describes a repository now: the newest finished scan of a
 * branch. A pull request shows proposed code, so it only counts when there is
 * nothing else.
 */
export function currentScan(scans: ScanResult[]): ScanResult | undefined {
  const done = scans.filter((s) => s.status === 'complete').sort((a, b) => when(b) - when(a));
  return done.find((s) => !s.pullRequest) ?? done[0];
}

function scanView(s: ScanResult) {
  const finished = s.status === 'complete';
  return {
    id: s.id,
    status: s.status,
    branch: s.branch,
    pullRequest: s.pullRequest ? { number: s.pullRequest.number, title: s.pullRequest.title } : null,
    commit: s.pullRequest?.headSha ?? null,
    scannedAt: s.completedAt ?? s.startedAt,
    // An unfinished scan has placeholder numbers; they must not look like a perfect score.
    score: finished ? s.stats.score : null,
    critical: finished ? s.stats.critical : null,
    warning: finished ? s.stats.warning : null,
    info: finished ? s.stats.info : null,
    fixed: finished ? s.stats.resolved : null,
    /** False: some checks did not finish, so "0 problems" does not mean clean. */
    complete: finished && !s.incomplete?.length,
    incomplete: s.incomplete ?? [],
  };
}

/** Rule, place and advice only. Code lines and patches stay in Aegis. */
function findingView(f: Finding) {
  return {
    id: f.id,
    severity: f.severity,
    rule: f.ruleId,
    title: redactSnippet(f.file, f.title),
    message: redactSnippet(f.file, f.message),
    file: f.file,
    line: f.line,
    steps: (f.remediation?.steps ?? []).map((s) => redactSnippet(f.file, s)),
    fixAvailable: Boolean(f.autofix),
  };
}

export function repoSummaries(scans: ScanResult[]) {
  const groups = new Map<string, ScanResult[]>();
  for (const s of scans) {
    const key = JSON.stringify([providerOf(s), s.repo, moduleOf(s)]);
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  return [...groups.entries()]
    .map(([key, group]) => {
      const [provider, repo, module] = JSON.parse(key) as [string, string, Module];
      const current = currentScan(group);
      const newest = [...group].sort((a, b) => when(b) - when(a))[0];
      return {
        provider,
        repo,
        module,
        current: current ? scanView(current) : null,
        /** A newer attempt that failed: the numbers above are older than they look. */
        lastAttemptFailed: newest.status === 'failed' && newest !== current,
        lastAttemptAt: newest.completedAt ?? newest.startedAt,
      };
    })
    .sort((a, b) => a.repo.localeCompare(b.repo) || a.module.localeCompare(b.module) || a.provider.localeCompare(b.provider));
}

export function repoDetail(scans: ScanResult[], provider: string, repo: string, module: Module) {
  const group = scans.filter((s) => s.repo === repo && providerOf(s) === provider && moduleOf(s) === module);
  if (!group.length) return null;
  const [summary] = repoSummaries(group);
  const rank = { critical: 0, warning: 1, info: 2 };
  const open = (currentScan(group)?.findings ?? []).filter((f) => !f.fixed).sort((a, b) => rank[a.severity] - rank[b.severity]);
  return {
    ...summary,
    findings: open.slice(0, MAX_FINDINGS).map(findingView),
    openFindings: open.length,
    history: [...group]
      .sort((a, b) => when(b) - when(a))
      .slice(0, HISTORY)
      .map(scanView),
  };
}

export function registerReadApi(app: FastifyInstance, opts: ReadApiOptions): void {
  /** Answers and returns null when the caller may not continue. */
  const allowed = (req: FastifyRequest, reply: FastifyReply): ScanResult[] | null => {
    reply.header('Cache-Control', 'private, no-store');
    if (!readTokenValid(req.headers.authorization, opts)) {
      reply.status(401).send({ error: 'Unauthorized' });
      return null;
    }
    if (!opts.owners.length) {
      reply.status(503).send({ error: 'not_configured' });
      return null;
    }
    return visibleScans(opts.listScans(), opts.owners);
  };

  app.get('/api/v1/security/repos', async (req, reply) => {
    const scans = allowed(req, reply);
    if (!scans) return reply;
    return { generatedAt: new Date().toISOString(), persistent: opts.persistent(), repos: repoSummaries(scans) };
  });

  app.get('/api/v1/security/repo', async (req, reply) => {
    const scans = allowed(req, reply);
    if (!scans) return reply;
    const q = req.query as Record<string, unknown>;
    const { provider = 'github', repo, module = 'code' } = q;
    if (typeof repo !== 'string' || typeof provider !== 'string' || !MODULES.includes(module as Module)) {
      return reply.status(400).send({ error: 'repo is required; module must be code or cloud' });
    }
    const detail = repoDetail(scans, provider, repo, module as Module);
    if (!detail) return reply.status(404).send({ error: 'not_found' });
    return { generatedAt: new Date().toISOString(), persistent: opts.persistent(), ...detail };
  });
}
