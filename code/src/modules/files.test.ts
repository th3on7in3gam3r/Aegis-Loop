import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { MAX_FILE_BYTES, readRepoFile, walkFiles } from './files.js';
import { scanCloudDirectory } from './cloud/scanner.js';
import { bugsRule } from '../scanner/rules/bugs.js';
import { injectionRule } from '../scanner/rules/injection.js';
import { secretsRule } from '../scanner/rules/secrets.js';

/**
 * A scanned repository is untrusted. It must never make Aegis read a file
 * outside its own checkout, whichever way the link is written.
 */
describe('repository files stay inside the repository', () => {
  let base: string;
  let repo: string;

  before(() => {
    base = mkdtempSync(join(tmpdir(), 'aegis-files-'));
    repo = join(base, 'repo');
    mkdirSync(join(repo, 'src'), { recursive: true });
    mkdirSync(join(base, 'host'));
    writeFileSync(join(base, 'host', 'server.js'), 'const password = "HOST-ONLY-VALUE";\n');
    writeFileSync(join(base, 'host', 'main.tf'), 'acl = "public-read"\n');
    writeFileSync(join(repo, 'src', 'ok.js'), 'module.exports = 1;\n');
    writeFileSync(join(repo, 'src', 'big.js'), 'x'.repeat(MAX_FILE_BYTES + 1));

    symlinkSync(join(base, 'host'), join(repo, 'src', 'absolute-dir'));
    symlinkSync('../../host', join(repo, 'src', 'relative-dir'));
    symlinkSync(join(base, 'host', 'server.js'), join(repo, 'src', 'file-link.js'));
    symlinkSync('/does/not/exist', join(repo, 'src', 'broken.js'));
    symlinkSync('.', join(repo, 'src', 'loop'));
  });

  after(() => rmSync(base, { recursive: true, force: true }));

  it('lists only real files and survives broken and looping links', () => {
    assert.deepEqual(walkFiles(repo).sort(), ['src/big.js', 'src/ok.js']);
  });

  it('refuses to read through a link or outside the root', () => {
    for (const path of [
      'src/absolute-dir/server.js',
      'src/relative-dir/server.js',
      'src/file-link.js',
      'src/broken.js',
      '../host/server.js',
      join(base, 'host', 'server.js'),
    ]) {
      assert.equal(readRepoFile(repo, path), null, path);
    }
    assert.equal(readRepoFile(repo, 'src/ok.js'), 'module.exports = 1;\n');
  });

  it('does not load oversized files', () => {
    assert.equal(readRepoFile(repo, 'src/big.js'), null);
  });

  it('reports nothing from outside, in any code rule or the cloud scan', async () => {
    const files = walkFiles(repo);
    const ctx = {
      scanId: 't',
      rootDir: repo,
      listFiles: () => files,
      readFile: (path: string) => readRepoFile(repo, path),
      incomplete: () => {},
    };
    for (const rule of [secretsRule, injectionRule, bugsRule]) {
      assert.deepEqual(rule.run(ctx), [], rule.id);
    }
    assert.deepEqual((await scanCloudDirectory(repo, 'o/r')).findings, []);
  });
});
