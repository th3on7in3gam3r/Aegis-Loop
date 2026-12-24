import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { __clearOsvCacheForTests, compareVersions } from '../osv.js';
import { runOsvDependencyScan } from './dependencies.js';

type Vuln = { severity?: string; summary?: string; name: string; ranges: Array<[string, string | null]> };

/** Answers like OSV does: IDs from the batch call, details one at a time. */
function osv(byPackage: Record<string, string[]>, records: Record<string, Vuln>, fail?: RegExp) {
  const calls: string[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push(url);
    if (fail?.test(url)) return new Response('no', { status: 503 });
    if (url.endsWith('/querybatch')) {
      const { queries } = JSON.parse(String(init?.body)) as { queries: Array<{ package: { name: string }; version: string }> };
      return Response.json({
        results: queries.map((q) => {
          const ids = byPackage[`${q.package.name}@${q.version}`];
          return ids ? { vulns: ids.map((id) => ({ id, modified: '2026-01-01' })) } : {};
        }),
      });
    }
    const id = decodeURIComponent(url.split('/').at(-1)!);
    const r = records[id];
    return Response.json({
      id,
      summary: r.summary ?? id,
      database_specific: { severity: r.severity },
      affected: [{ package: { name: r.name, ecosystem: 'npm' }, ranges: [{ type: 'SEMVER', events: r.ranges.flatMap(([i, f]) => [{ introduced: i }, ...(f ? [{ fixed: f }] : [])]) }] }],
    });
  };
  return { fetchImpl, calls };
}

async function run(files: Record<string, unknown>, api: ReturnType<typeof osv>) {
  const text = Object.fromEntries(Object.entries(files).map(([f, v]) => [f, typeof v === 'string' ? v : JSON.stringify(v, null, 2)]));
  const incomplete: string[] = [];
  const findings = await runOsvDependencyScan(
    { scanId: 't', rootDir: '/', listFiles: () => Object.keys(text), readFile: (f) => text[f] ?? null, incomplete: (r) => void incomplete.push(r) },
    api.fetchImpl
  );
  return { findings, incomplete };
}

describe('dependency scan', () => {
  beforeEach(__clearOsvCacheForTests);

  it('reports the real severity and the fix for the installed release line', async () => {
    const api = osv(
      { 'pkg@4.1.0': ['GHSA-low', 'GHSA-crit'] },
      {
        'GHSA-low': { name: 'pkg', severity: 'LOW', ranges: [['0', '4.1.5']] },
        'GHSA-crit': { name: 'pkg', severity: 'CRITICAL', summary: 'Remote code execution', ranges: [['0', '3.2.2'], ['4.0.0', '4.2.0']] },
      }
    );
    const { findings } = await run({ 'package.json': { dependencies: { pkg: '^4.1.0' } } }, api);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].severity, 'critical');
    assert.match(findings[0].message, /Remote code execution/);
    assert.match(findings[0].message, /Fixed in 4\.2\.0/);
    assert.equal(JSON.parse(findings[0].autofix!.patchedFile).dependencies.pkg, '^4.2.0');
  });

  it('checks installed versions from the lockfile, including indirect packages', async () => {
    const api = osv({ 'deep@1.0.0': ['GHSA-a'] }, { 'GHSA-a': { name: 'deep', severity: 'HIGH', ranges: [['0', '1.0.1']] } });
    const { findings } = await run(
      {
        'package.json': { dependencies: { top: '^2.0.0' } },
        'package-lock.json': { lockfileVersion: 3, packages: { '': {}, 'node_modules/top': { version: '2.5.0' }, 'node_modules/top/node_modules/deep': { version: '1.0.0', dev: true } } },
      },
      api
    );
    assert.equal(findings.length, 1);
    assert.equal(findings[0].file, 'package-lock.json');
    assert.ok(findings[0].line > 1);
    assert.match(findings[0].message, /installed by another package/);
    assert.match(findings[0].message, /development only/);
    assert.equal(findings[0].autofix, undefined);
  });

  it('checks package.json files in subfolders, and workspaces once', async () => {
    const api = osv({ 'x@1.0.0': ['GHSA-x'] }, { 'GHSA-x': { name: 'x', severity: 'MODERATE', ranges: [['0', null]] } });
    const { findings } = await run(
      {
        'code/package.json': { dependencies: { x: '1.0.0' } },
        'mono/package.json': { workspaces: ['a'] },
        'mono/a/package.json': { dependencies: { x: '^1.0.0' } },
        'mono/package-lock.json': { lockfileVersion: 3, packages: { '': {}, a: {}, 'node_modules/a': { link: true }, 'node_modules/x': { version: '1.0.0' } } },
      },
      api
    );
    assert.deepEqual(findings.map((f) => f.file).sort(), ['code/package.json', 'mono/a/package.json']);
    assert.match(findings[0].message, /No single version fixes/);
  });

  it('offers no automatic fix across a major version', async () => {
    const api = osv({ 'y@1.0.0': ['GHSA-y'] }, { 'GHSA-y': { name: 'y', severity: 'HIGH', ranges: [['0', '2.0.0']] } });
    const { findings } = await run({ 'package.json': { dependencies: { y: '^1.0.0' } } }, api);
    assert.match(findings[0].message, /Fixed in 2\.0\.0/);
    assert.equal(findings[0].autofix, undefined);
  });

  it('says so when OSV does not answer, instead of looking clean', async () => {
    const { findings, incomplete } = await run({ 'package.json': { dependencies: { z: '1.0.0' } } }, osv({}, {}, /querybatch/));
    assert.deepEqual(findings, []);
    assert.equal(incomplete.length, 1);
  });

  it('still reports a vulnerability whose details fail, as a warning', async () => {
    const { findings, incomplete } = await run({ 'package.json': { dependencies: { z: '1.0.0' } } }, osv({ 'z@1.0.0': ['GHSA-z'] }, {}, /vulns/));
    assert.equal(findings[0].severity, 'warning');
    assert.equal(incomplete.length, 1);
  });

  it('admits which lockfiles it cannot read', async () => {
    const { incomplete } = await run({ 'package.json': { dependencies: { z: '1.0.0' } }, 'yarn.lock': '' }, osv({}, {}));
    assert.match(incomplete[0], /yarn\.lock/);
  });

  it('orders versions', () => {
    assert.ok(compareVersions('1.10.0', '1.9.9') > 0);
    assert.ok(compareVersions('2.0.0-beta.2', '2.0.0-beta.10') < 0);
    assert.ok(compareVersions('2.0.0-rc.1', '2.0.0') < 0);
  });
});
