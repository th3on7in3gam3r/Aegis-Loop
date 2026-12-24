import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { FindingDraft } from '../../types.js';
import { bugsRule } from './bugs.js';
import { maskSecret, redactFindings, secretsRule } from './secrets.js';

/** Fakes are joined at run time so this file never contains a token-shaped string. */
const fake = {
  github: 'ghp_' + 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5',
  stripe: 'sk_' + 'live_' + 'aB3dE5fG7hJ9kL1mN3pQ',
  openai: 'sk-' + 'proj-' + 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5',
  google: 'AIza' + 'SyB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3z',
  pem: '-----BEGIN ' + 'PRIVATE KEY-----',
  serviceRole: ['eyJhbGciOiJIUzI1NiJ9', Buffer.from('{"iss":"supabase","role":"service_role"}').toString('base64url'), 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9v'].join('.'),
  anon: ['eyJhbGciOiJIUzI1NiJ9', Buffer.from('{"iss":"supabase","role":"anon"}').toString('base64url'), 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9v'].join('.'),
};

function scan(files: Record<string, string>): FindingDraft[] {
  const ctx = {
    scanId: 't',
    rootDir: '/',
    listFiles: () => Object.keys(files),
    readFile: (f: string) => files[f] ?? null,
    incomplete: () => {},
  };
  return redactFindings([...secretsRule.run(ctx), ...bugsRule.run(ctx)]);
}
const ids = (files: Record<string, string>) => scan(files).filter((f) => f.ruleId !== 'bug/console-log').map((f) => f.ruleId);

describe('secret detection', () => {
  it('finds all five kinds the old scanner missed four of', () => {
    assert.deepEqual(ids({ '.env': 'DB_PASSWORD=Tr0ub4dor-and-3' }), ['env-secret']);
    assert.deepEqual(ids({ 'certs/server.pem': fake.pem }), ['private-key']);
    assert.deepEqual(ids({ 'config.json': '{ "api_key": "a1b2c3d4e5f6g7h8i9j0" }' }), ['generic-api-key']);
    assert.deepEqual(ids({ 'app/a.js': `const t = "${fake.github}";` }), ['github-token']);
    assert.deepEqual(ids({ 'app/b.js': 'const password = "hunter2hunter2";' }), ['hardcoded-password']);
  });

  it('finds provider keys in any text file, even in comments', () => {
    assert.deepEqual(ids({ 'README.md': `key: ${fake.stripe}` }), ['stripe-secret']);
    assert.deepEqual(ids({ 'deploy.yml': `  OPENAI: ${fake.openai}` }), ['openai-key']);
    assert.deepEqual(ids({ 'a.ts': `// old: ${fake.github}` }), ['github-token']);
    assert.deepEqual(ids({ 'a.py': 'db = "postgresql://app:S3cretValue@db.example.com/x"' }), ['connection-password']);
  });

  it('tells a Supabase service role key from the public one', () => {
    assert.deepEqual(ids({ 'a.ts': `const k = "${fake.serviceRole}";` }), ['service-role-key']);
    assert.deepEqual(ids({ 'a.ts': `const k = "${fake.anon}";` }), []);
  });

  it('rates a Google key as a warning and explains Firebase', () => {
    const [f] = scan({ 'firebase-applet-config.json': `{ "apiKey": "${fake.google}" }` });
    assert.equal(f.ruleId, 'google-api-key');
    assert.equal(f.severity, 'warning');
    assert.match(f.message, /Firebase/);
  });

  it('stays quiet about placeholders, labels and references', () => {
    for (const [file, text] of Object.entries({
      '.env.example': 'API_KEY=a1b2c3d4e5f6g7h8i9j0',
      '.env': 'NEXT_PUBLIC_SUPABASE_ANON_KEY=a1b2c3d4e5f6g7h8i9j0\nAPI_KEY=changeme\nSECRET=',
      'a.ts': [
        "const password = process.env.PASSWORD ?? 'fallback-value';",
        "const labels = { password: 'Password', passwordHint: 'At least 12 characters1' };",
        "const apiKey = 'your-api-key-here-12345';",
        "const field = { token: 'csrf_token' };",
        "const reset = { password: '/reset-password' };",
        'const url = `postgres://user:${password}@host/db`;',
      ].join('\n'),
      'docker-compose.yml': 'url: postgres://postgres:devpassword1@localhost:5432/app',
      'b.tsx': '<input type="password" autoComplete="new-password" />',
    })) {
      assert.deepEqual(ids({ [file]: text }), [], file);
    }
  });

  it('lowers guesses in tests, but not real provider keys', () => {
    assert.equal(scan({ 'src/a.test.ts': 'const password = "hunter2hunter2";' })[0].severity, 'warning');
    assert.equal(scan({ 'src/a.test.ts': `const t = "${fake.github}";` })[0].severity, 'critical');
  });
});

describe('findings never carry a secret', () => {
  it('masks the snippet and the old line, and keeps a clean fix', () => {
    const [f] = scan({ 'a.js': `const token = "${fake.github}";\n` });
    assert.ok(!JSON.stringify(f).includes(fake.github));
    assert.match(f.snippet, /ghp_••••/);
    assert.equal(f.autofix?.patchedFile, "const token = process.env.GITHUB_TOKEN ?? '' /* moved to env */;\n");
  });

  it('replaces the secret, not the first string on the line', () => {
    const [f] = scan({ 'a.js': `connect("primary", "${fake.github}");` });
    assert.match(f.autofix!.fixedLine, /^connect\("primary", process\.env\.GITHUB_TOKEN/);
  });

  it('masks it in other rules too, and drops fixes that would still hold one', () => {
    const findings = scan({
      'a.js': `const password = "hunter2hunter2";\nconsole.log("${fake.stripe}");\nif (a == b) {}\n`,
    });
    assert.ok(findings.length >= 4);
    const all = JSON.stringify(findings);
    assert.ok(!all.includes('hunter2hunter2'));
    assert.ok(!all.includes(fake.stripe));
    assert.ok(findings.every((f) => !f.autofix));
  });

  it('shows short values as dots only', () => {
    assert.equal(maskSecret('hunter2'), '••••••••');
  });
});
