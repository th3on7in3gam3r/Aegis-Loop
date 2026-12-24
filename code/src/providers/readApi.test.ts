import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { parseOwners, readTokenValid, registerReadApi, type ReadApiOptions } from './readApi.js';
import type { Finding, ScanResult } from '../types.js';

const TOKEN = 'read-token-0123456789-abcdefghijklmnop';
const AUTH = { authorization: `Bearer ${TOKEN}` };
// Built at run time so this file never holds something that looks like a real key.
const LEAKED = ['ghp', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('_');

const finding = (over: Partial<Finding> = {}): Finding => ({
  id: 'f1', scanId: 's', severity: 'warning', ruleId: 'bug/x', title: 'Problem', file: 'src/a.ts', line: 3, message: 'Explanation',
  snippet: 'const PRIVATE_CODE = 1', autofix: { description: '', originalLine: 'PRIVATE_CODE', fixedLine: '', patchedFile: 'PRIVATE_CODE' }, fixed: false, ...over,
});
const scan = (over: Partial<ScanResult> = {}): ScanResult => ({
  id: Math.random().toString(36).slice(2), module: 'code', userLogin: 'Jerless', repo: 'j/app', branch: 'main', status: 'complete',
  startedAt: '2026-12-01T10:00:00Z', completedAt: '2026-12-01T10:00:05Z', findings: [], stats: { critical: 0, warning: 0, info: 0, resolved: 0, score: 100 }, ...over,
});
const pr = { number: 7, url: 'https://github.com/j/app/pull/7', title: 'PR', headBranch: 'x', baseBranch: 'main', headSha: 'abc' };

function server(scans: ScanResult[], over: Partial<ReadApiOptions> = {}) {
  const app = Fastify();
  let reads = 0;
  registerReadApi(app, {
    token: TOKEN, owners: ['jerless', 'forgejo:jerless'], otherSecrets: ['', 'summary-secret'], persistent: () => true,
    listScans: () => (reads++, scans), ...over,
  });
  return {
    reads: () => reads,
    get: async (url: string, headers: Record<string, string> = AUTH) => {
      const r = await app.inject({ method: 'GET', url: `/api/v1/security/${url}`, headers });
      return { status: r.statusCode, text: r.body, body: r.json(), headers: r.headers };
    },
    post: (url: string) => app.inject({ method: 'POST', url: `/api/v1/security/${url}`, headers: AUTH }),
  };
}

describe('read-only API access', () => {
  it('refuses missing and wrong keys without reading scans', async () => {
    const s = server([scan()]);
    for (const h of [{}, { authorization: 'Bearer nope' }, { authorization: `Basic ${TOKEN}` }, { authorization: 'Bearer summary-secret' }]) {
      assert.equal((await s.get('repos', h as Record<string, string>)).status, 401);
      assert.equal((await s.get('repo?repo=j/app', h as Record<string, string>)).status, 401);
    }
    assert.equal(s.reads(), 0);
  });
  it('is off without a key, with a short key, or when the key is reused', () => {
    assert.equal(readTokenValid('Bearer ', { token: '', otherSecrets: [] }), false);
    assert.equal(readTokenValid('Bearer short', { token: 'short', otherSecrets: [] }), false);
    assert.equal(readTokenValid(`Bearer ${TOKEN}`, { token: TOKEN, otherSecrets: [TOKEN] }), false);
  });
  it('shows nothing until an owner is set, and has no way to write', async () => {
    assert.equal((await server([scan()], { owners: [] }).get('repos')).status, 503);
    assert.equal((await server([]).post('repos')).statusCode, 404);
    assert.deepEqual(parseOwners(' Jerless, forgejo:Jerless jerless '), ['jerless', 'forgejo:jerless']);
  });
});

describe('repository list', () => {
  it('leaves out other people, scans without an owner, and demos', async () => {
    const { body, headers } = await server([
      scan(),
      scan({ repo: 'x/theirs', userLogin: 'someone' }),
      scan({ repo: 'x/unowned', userLogin: undefined }),
      scan({ repo: 'x/same-name-elsewhere', userLogin: 'gitlab:jerless' }),
      scan({ repo: 'aegis-loop/sample-app' }),
    ]).get('repos');
    assert.deepEqual(body.repos.map((r: { repo: string }) => r.repo), ['j/app']);
    assert.match(String(headers['cache-control']), /no-store/);
  });
  it('prefers the newest branch scan over a newer pull request, and flags a failed attempt', async () => {
    const { body } = await server([
      scan({ id: 'old', completedAt: '2026-12-01T00:00:00Z' }),
      scan({ id: 'branch', completedAt: '2026-12-02T00:00:00Z' }),
      scan({ id: 'pr', completedAt: '2026-12-03T00:00:00Z', pullRequest: pr }),
      scan({ id: 'failed', completedAt: '2026-12-04T00:00:00Z', status: 'failed' }),
    ]).get('repos');
    assert.equal(body.repos.length, 1);
    assert.equal(body.repos[0].current.id, 'branch');
    assert.equal(body.repos[0].lastAttemptFailed, true);
    assert.equal(body.repos[0].lastAttemptAt, '2026-12-04T00:00:00Z');
  });
  it('never presents an unfinished or failed scan as clean', async () => {
    const { body } = await server([
      scan({ repo: 'j/partial', incomplete: ['Package check could not finish.'] }),
      scan({ repo: 'j/failed', status: 'failed' }),
    ]).get('repos');
    const [failed, partial] = body.repos;
    assert.equal(failed.current, null);
    assert.equal(partial.current.complete, false);
    assert.equal(partial.current.incomplete.length, 1);
    const detail = (await server([scan({ status: 'failed' })]).get('repo?repo=j/app')).body;
    assert.equal(detail.history[0].score, null);
  });
  it('keeps the same name on two Git servers, and code and cloud, apart', async () => {
    const { body } = await server([scan(), scan({ userLogin: 'forgejo:jerless' }), scan({ module: 'cloud' }), scan({ module: 'attack' })]).get('repos');
    assert.deepEqual(
      body.repos.map((r: { provider: string; module: string }) => `${r.provider}/${r.module}`),
      ['github/cloud', 'forgejo/code', 'github/code']
    );
  });
});

describe('one repository', () => {
  it('lists open problems, worst first, without code or secrets', async () => {
    const { body, text } = await server([
      scan({
        findings: [
          finding(),
          finding({ id: 'f2', severity: 'critical', ruleId: 'secrets', message: `Found ${LEAKED}`, remediation: { summary: '', steps: [`Remove ${LEAKED}`] } }),
          finding({ id: 'f3', fixed: true }),
        ],
      }),
    ]).get('repo?repo=j/app');
    assert.deepEqual(body.findings.map((f: { id: string }) => f.id), ['f2', 'f1']);
    assert.equal(body.openFindings, 2);
    assert.equal(body.findings[1].fixAvailable, true);
    for (const secret of ['PRIVATE_CODE', LEAKED, 'Jerless']) assert.ok(!text.includes(secret), secret);
  });
  it('answers 404 for other people’s repositories and 400 for bad requests', async () => {
    const s = server([scan(), scan({ repo: 'x/theirs', userLogin: 'someone' })]);
    assert.equal((await s.get('repo?repo=x/theirs')).status, 404);
    assert.equal((await s.get('repo?repo=j/app&provider=forgejo')).status, 404);
    for (const q of ['repo', 'repo?repo=j/app&module=attack', 'repo?repo=a&repo=b']) assert.equal((await s.get(q)).status, 400, q);
  });
  it('limits very long lists but says how many there are', async () => {
    const findings = Array.from({ length: 250 }, (_, i) => finding({ id: `f${i}` }));
    const { body } = await server([scan({ findings })]).get('repo?repo=j/app');
    assert.deepEqual([body.findings.length, body.openFindings], [200, 250]);
  });
});
