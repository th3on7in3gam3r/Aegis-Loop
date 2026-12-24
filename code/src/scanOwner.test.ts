import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { repairScanOwner, scanOwner } from './scanOwner.js';
import { listScans, saveScan } from './store.js';
import type { ScanResult } from './types.js';

const scan = (over: Partial<ScanResult>): ScanResult => ({
  id: 'owner-test',
  module: 'code',
  repo: 'sam/private',
  branch: 'main',
  status: 'complete',
  startedAt: new Date().toISOString(),
  findings: [],
  stats: { critical: 0, warning: 0, info: 0, resolved: 0, score: 100 },
  ...over,
});

describe('scan ownership', () => {
  it('keeps GitHub logins as they are', () => {
    assert.equal(scanOwner('github', 'sam'), 'sam');
    assert.equal(scanOwner(undefined, 'sam'), 'sam');
  });

  it('never shows a Forgejo scan to a GitHub user with the same name', () => {
    saveScan(scan({ provider: 'forgejo', userLogin: scanOwner('forgejo', 'sam') }));
    assert.deepEqual(listScans('code', 'sam'), []);
    assert.equal(listScans('code', 'forgejo:sam').length, 1);
  });

  it('repairs scans saved under the bare name, once', () => {
    const saved = scan({ provider: 'forgejo', userLogin: 'sam' });
    assert.equal(repairScanOwner(saved, ''), true);
    assert.equal(saved.userLogin, 'forgejo:sam');
    assert.equal(repairScanOwner(saved, ''), false);
  });

  it('recognises older Forgejo scans by their pull request address', () => {
    const pullRequest = {
      number: 1, title: '', headBranch: '', baseBranch: '', headSha: '',
      url: 'https://git.example.com/sam/private/pulls/1',
    };
    const saved = scan({ userLogin: 'sam', pullRequest });
    assert.equal(repairScanOwner(saved, 'https://git.example.com/'), true);
    const github = scan({ userLogin: 'sam', pullRequest: { ...pullRequest, url: 'https://github.com/sam/p/pull/1' } });
    assert.equal(repairScanOwner(github, 'https://git.example.com'), false);
  });
});
