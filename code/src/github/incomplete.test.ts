import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildScanCompleteEmail } from '../email/templates/scan-complete.js';
import { statusFor } from '../providers/forgejo.js';
import type { ScanResult } from '../types.js';
import { formatPrComment, statusDescription } from './pr.js';

const scan = (incomplete?: string[]): ScanResult => ({
  id: 's', module: 'code', repo: 'a/b', branch: 'main', status: 'complete', startedAt: '2026-01-01T00:00:00Z',
  findings: [], stats: { critical: 0, warning: 0, info: 0, resolved: 0, score: 100 }, incomplete,
});

describe('an unfinished scan never looks clean', () => {
  const unfinished = scan(['Dependencies could not be checked.']);

  it('in comments, statuses and email', () => {
    const comment = formatPrComment(unfinished, 'https://x');
    assert.match(comment, /incomplete/i);
    assert.doesNotMatch(comment, /Clean scan|🟢/);
    assert.equal(statusFor(unfinished, 'https://x').state, 'warning');
    assert.match(statusDescription(unfinished), /^Incomplete/);
    const email = buildScanCompleteEmail({ scan: unfinished, topFindings: [], variant: 'complete' } as never);
    assert.match(email.subject, /incomplete/);
    assert.match(email.html, /Dependencies could not be checked/);
  });

  it('while a finished one still does', () => {
    assert.match(formatPrComment(scan(), 'https://x'), /Clean scan/);
    assert.equal(statusFor(scan(), 'https://x').state, 'success');
  });
});
