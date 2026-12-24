import { randomUUID } from 'node:crypto';
import type { Finding, RuleContext, ScanResult } from '../types.js';
import { runOsvDependencyScan } from './rules/dependencies.js';
import { bugsRule } from './rules/bugs.js';
import { injectionRule } from './rules/injection.js';
import { redactFindings, secretsRule } from './rules/secrets.js';
import { readRepoFile, walkFiles } from '../modules/files.js';
import { attachRemediation } from '../modules/remediation.js';
import { calcStats } from '../modules/stats.js';

const SYNC_RULES = [secretsRule, injectionRule, bugsRule];

export async function scanDirectory(
  rootDir: string,
  repoLabel: string,
  branch = 'main'
): Promise<ScanResult> {
  const scanId = randomUUID();
  const files = walkFiles(rootDir);

  const incomplete = new Set<string>();

  const ctx: RuleContext = {
    scanId,
    rootDir,
    readFile: (path, maxBytes) => readRepoFile(rootDir, path, maxBytes),
    listFiles: () => files,
    incomplete: (reason) => void incomplete.add(reason),
  };

  const syncDrafts = SYNC_RULES.flatMap((rule) => rule.run(ctx));
  const osvDrafts = await runOsvDependencyScan(ctx);
  const drafts = redactFindings([...syncDrafts, ...osvDrafts]);

  const findings: Finding[] = drafts.map((draft) => ({
    ...attachRemediation(draft),
    id: randomUUID(),
    scanId,
    fixed: false,
  }));

  const now = new Date().toISOString();

  return {
    id: scanId,
    module: 'code',
    repo: repoLabel,
    branch,
    status: 'complete',
    startedAt: now,
    completedAt: now,
    findings,
    stats: calcStats(findings),
    ...(incomplete.size ? { incomplete: [...incomplete] } : {}),
  };
}
