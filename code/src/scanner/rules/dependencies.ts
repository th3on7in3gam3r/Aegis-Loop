import type { FindingDraft, RuleContext } from '../../types.js';
import { compareVersions, queryOsv } from '../osv.js';

const MAX_LOCK_BYTES = 30_000_000;
const EXACT = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/;

interface Dependency {
  name: string;
  version: string;
  /** File to point at, and the text to find in it. */
  file: string;
  needle: string;
  dev: boolean;
  /** Set when package.json asks for it by name. */
  direct?: { file: string; range: string };
}

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

interface LockPackage {
  name?: string;
  version?: string;
  link?: boolean;
  dev?: boolean;
  dependencies?: Record<string, LockPackage | string>;
}

const dirOf = (file: string) => file.replace(/[^/]*$/, '');
const parse = <T>(text: string | null): T | null => {
  try {
    return text ? (JSON.parse(text) as T) : null;
  } catch {
    return null;
  }
};

/** Installed versions from an npm lockfile (formats 1, 2 and 3). */
function fromLock(lock: { packages?: Record<string, LockPackage>; dependencies?: Record<string, LockPackage> }) {
  const out: Array<{ name: string; version: string; dev: boolean; needle: string }> = [];
  if (lock.packages) {
    for (const [path, p] of Object.entries(lock.packages)) {
      const at = path.lastIndexOf('node_modules/');
      if (at < 0 || p.link || !p.version) continue;
      out.push({ name: p.name ?? path.slice(at + 13), version: p.version, dev: Boolean(p.dev), needle: `"${path}"` });
    }
    return out;
  }
  const visit = (deps: Record<string, LockPackage | string> = {}) => {
    for (const [name, p] of Object.entries(deps)) {
      if (typeof p === 'string') continue;
      if (p.version) out.push({ name, version: p.version, dev: Boolean(p.dev), needle: `"${name}"` });
      visit(p.dependencies);
    }
  };
  visit(lock.dependencies);
  return out;
}

function collect(ctx: RuleContext): Dependency[] {
  const files = ctx.listFiles();
  const all = new Set(files);
  const found: Dependency[] = [];
  const locks = new Map<string, { covers: Set<string> }>();

  for (const file of files.filter((f) => /(?:^|\/)(?:package-lock|npm-shrinkwrap)\.json$/.test(f))) {
    const dir = dirOf(file);
    const lock = parse<Parameters<typeof fromLock>[0]>(ctx.readFile(file, MAX_LOCK_BYTES));
    if (!lock) {
      ctx.incomplete(`${file} could not be read, so exact versions were not checked.`);
      continue;
    }
    // Workspace folders are listed in the root lockfile by their path.
    const covers = new Set(['', ...Object.keys(lock.packages ?? {}).filter((p) => !p.includes('node_modules/') && p)].map((p) => (p ? `${dir}${p}/` : dir)));
    locks.set(dir, { covers });

    const direct = new Map<string, { file: string; range: string }>();
    for (const covered of covers) {
      const manifestFile = `${covered}package.json`;
      const m = all.has(manifestFile) ? parse<Manifest>(ctx.readFile(manifestFile)) : null;
      for (const [name, range] of Object.entries({ ...m?.optionalDependencies, ...m?.devDependencies, ...m?.dependencies })) {
        if (!direct.has(name)) direct.set(name, { file: manifestFile, range });
      }
    }
    for (const p of fromLock(lock)) {
      const topLevel = p.needle === `"node_modules/${p.name}"` || !lock.packages;
      found.push({ ...p, file, direct: topLevel ? direct.get(p.name) : undefined });
    }
  }

  for (const file of files.filter((f) => /(?:^|\/)package\.json$/.test(f))) {
    const dir = dirOf(file);
    if ([...locks.values()].some((l) => l.covers.has(dir))) continue;
    const manifest = parse<Manifest>(ctx.readFile(file));
    if (!manifest) {
      ctx.incomplete(`${file} is not valid JSON, so its dependencies were not checked.`);
      continue;
    }
    const other = ['yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb'].find((l) => all.has(dir + l));
    if (other) ctx.incomplete(`${dir}${other} is not supported yet. Only the packages named in ${file} were checked.`);
    for (const [deps, dev] of [[{ ...manifest.optionalDependencies, ...manifest.dependencies }, false], [manifest.devDependencies ?? {}, true]] as const) {
      for (const [name, range] of Object.entries(deps)) {
        // Without a lockfile the lowest allowed version is the best guess.
        const version = String(range).replace(/^[\^~>=v\s]+/, '').split(/\s/)[0];
        if (EXACT.test(version)) found.push({ name, version, dev, file, needle: `"${name}"`, direct: { file, range } });
      }
    }
  }
  return found;
}

/** Same major version (or same minor before 1.0): expected to be safe to install. */
function isSmallStep(from: string, to: string): boolean {
  const [a, b] = [from, to].map((v) => v.split('.'));
  return a[0] === b[0] && (a[0] !== '0' || a[1] === b[1]);
}

function lineOf(content: string | null, needle: string): number {
  const at = content?.indexOf(needle) ?? -1;
  return at < 0 ? 1 : content!.slice(0, at).split('\n').length;
}

export async function runOsvDependencyScan(ctx: RuleContext, fetchImpl?: Parameters<typeof queryOsv>[1]): Promise<FindingDraft[]> {
  const dependencies = collect(ctx);
  if (!dependencies.length) return [];

  const { vulns, problems } = await queryOsv(dependencies, fetchImpl);
  problems.forEach(ctx.incomplete);

  const findings: FindingDraft[] = [];
  const seen = new Set<string>();

  for (const dep of dependencies) {
    const known = vulns.get(`${dep.name}@${dep.version}`);
    const key = `${dep.file}|${dep.name}@${dep.version}`;
    if (!known || seen.has(key)) continue;
    seen.add(key);

    const fixes = known.map((v) => v.fixedVersion);
    // Only a version that clears every known problem counts as the fix.
    const fix = fixes.every(Boolean) ? (fixes as string[]).sort(compareVersions).at(-1) : undefined;
    const ids = known.slice(0, 3).map((v) => v.id).join(', ') + (known.length > 3 ? ` and ${known.length - 3} more` : '');
    const at = dep.direct ? { file: dep.direct.file, needle: `"${dep.name}"` } : dep;
    const content = ctx.readFile(at.file, MAX_LOCK_BYTES);

    let autofix: FindingDraft['autofix'];
    const range = dep.direct?.range;
    if (dep.direct && range && fix && content && isSmallStep(dep.version, fix) && /^[\^~]?\d/.test(range)) {
      const newRange = `${/^[\^~]/.exec(range)?.[0] ?? ''}${fix}`;
      const pattern = new RegExp(`("${escape(dep.name)}"\\s*:\\s*)"${escape(range)}"`);
      if (pattern.test(content)) {
        autofix = {
          description: `Upgrade ${dep.name} to ${newRange}, then run npm install to update the lockfile`,
          originalLine: `"${dep.name}": "${range}"`,
          fixedLine: `"${dep.name}": "${newRange}"`,
          patchedFile: content.replace(pattern, (_, before: string) => `${before}"${newRange}"`),
        };
      }
    }

    findings.push({
      severity: known[0].severity,
      ruleId: 'osv-dependency',
      title: `Vulnerable dependency: ${dep.name}@${dep.version}`,
      file: at.file,
      line: lineOf(content, at.needle),
      message: [
        `${known[0].summary} (${ids}).`,
        fix ? `Fixed in ${fix}.` : 'No single version fixes every problem yet.',
        dep.direct ? '' : 'It is installed by another package.',
        dep.dev ? 'Used for development only.' : '',
      ].filter(Boolean).join(' '),
      snippet: `"${dep.name}": "${range ?? dep.version}"`,
      autofix,
    });
  }
  return findings;
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}
