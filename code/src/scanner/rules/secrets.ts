import type { Finding, FindingDraft, ScanRule } from '../../types.js';

/**
 * Secret detection.
 *
 * Findings are stored, shown in the dashboard and used in emails and pull
 * request comments, so a finding must never contain the secret it is about.
 * `redactFindings` enforces that for every rule, not only this one: another
 * rule can report the same line.
 */

interface TokenPattern {
  id: string;
  severity: FindingDraft['severity'];
  title: string;
  regex: RegExp;
  envVar?: string;
  advice?: string;
}

/** Formats that identify themselves. Reported wherever they appear, comments and tests included. */
const TOKEN_PATTERNS: TokenPattern[] = [
  { id: 'private-key', severity: 'critical', title: 'Private key in the repository', regex: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  { id: 'aws-access-key', severity: 'critical', title: 'Hardcoded AWS access key', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, envVar: 'AWS_ACCESS_KEY_ID' },
  { id: 'stripe-secret', severity: 'critical', title: 'Hardcoded Stripe secret key', regex: /\b(?:sk|rk)_live_[0-9a-zA-Z]{16,}/, envVar: 'STRIPE_SECRET_KEY' },
  { id: 'webhook-secret', severity: 'critical', title: 'Hardcoded webhook signing secret', regex: /\bwhsec_[0-9a-zA-Z+/=]{24,}/, envVar: 'WEBHOOK_SECRET' },
  { id: 'github-token', severity: 'critical', title: 'Hardcoded GitHub token', regex: /\b(?:gh[pousr]_[0-9A-Za-z]{36,}|github_pat_[0-9A-Za-z_]{50,})/, envVar: 'GITHUB_TOKEN' },
  { id: 'gitlab-token', severity: 'critical', title: 'Hardcoded GitLab token', regex: /\bglpat-[0-9A-Za-z_-]{20,}/, envVar: 'GITLAB_TOKEN' },
  { id: 'npm-token', severity: 'critical', title: 'Hardcoded npm token', regex: /\bnpm_[0-9A-Za-z]{36}\b/, envVar: 'NPM_TOKEN' },
  { id: 'slack-token', severity: 'critical', title: 'Hardcoded Slack token', regex: /\bxox[abeprs]-[0-9A-Za-z-]{20,}/, envVar: 'SLACK_TOKEN' },
  { id: 'slack-webhook', severity: 'critical', title: 'Slack webhook address', regex: /https:\/\/hooks\.slack\.com\/services\/T[0-9A-Z]+\/B[0-9A-Z]+\/[0-9A-Za-z]{20,}/, envVar: 'SLACK_WEBHOOK_URL' },
  { id: 'anthropic-key', severity: 'critical', title: 'Hardcoded Anthropic API key', regex: /\bsk-ant-[0-9A-Za-z_-]{24,}/, envVar: 'ANTHROPIC_API_KEY' },
  { id: 'openai-key', severity: 'critical', title: 'Hardcoded OpenAI API key', regex: /\bsk-(?:proj-|svcacct-)?[0-9A-Za-z_-]{32,}/, envVar: 'OPENAI_API_KEY' },
  { id: 'sendgrid-key', severity: 'critical', title: 'Hardcoded SendGrid API key', regex: /\bSG\.[0-9A-Za-z_-]{20,}\.[0-9A-Za-z_-]{40,}/, envVar: 'SENDGRID_API_KEY' },
  { id: 'resend-key', severity: 'critical', title: 'Hardcoded Resend API key', regex: /\bre_[0-9A-Za-z]{8,}_[0-9A-Za-z]{20,}/, envVar: 'RESEND_API_KEY' },
  {
    id: 'google-api-key',
    severity: 'warning',
    title: 'Google API key',
    regex: /\bAIza[0-9A-Za-z_-]{35}/,
    envVar: 'GOOGLE_API_KEY',
    advice:
      'A Firebase web key is public by design and safe here if your security rules are strict and the key is restricted to Firebase. Any other Google key (Gemini, Maps server key) must be moved out and replaced.',
  },
];

/** `postgres://user:password@host` and similar. Group 1 is the password. */
const URL_PASSWORD = /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|https?):\/\/[^\s:/@'"`]*:([^\s:/@'"`]{4,})@/;
const LOCAL_HOST = /@(?:localhost|127\.0\.0\.1|\[::1\]|db|postgres|mysql|redis|mongo)(?=[:/?'"`\s]|$)/;
const JWT = /\beyJ[0-9A-Za-z_-]{10,}\.(eyJ[0-9A-Za-z_-]{10,})\.[0-9A-Za-z_-]{20,}/;

/** `name = "value"`, `"name": "value"`, `name: 'value'`. Groups: name, quote, value. */
const ASSIGNMENT = /([\w.-]*?(?:api[_-]?key|secret|token|password|passwd|pwd|private[_-]?key|access[_-]?key))["'`]?\s*(?::\s*string\s*)?[:=]\s*(["'`])([^"'`\s]+)\2/gi;
/** `NAME=value` in a .env file. */
const ENV_LINE = /^\s*(?:export\s+)?([A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PWD|PASS|CREDENTIALS|DATABASE_URL)[A-Z0-9_]*)\s*=\s*["']?([^"'#\s]+)/i;
const PUBLIC_ENV = /^(?:NEXT_PUBLIC_|VITE_|EXPO_PUBLIC_|REACT_APP_|PUBLIC_)|PUBLISHABLE|PUBLIC_KEY|ANON_KEY/i;

const SKIP_FILES = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|composer\.lock|Cargo\.lock|poetry\.lock|go\.sum)$|\.min\.(?:js|css)$|\.(?:png|jpe?g|gif|webp|avif|ico|svg|pdf|zip|gz|tgz|br|woff2?|ttf|otf|eot|mp[34]|webm|wav|ogg|mov|wasm|map)$/i;
const ENV_FILE = /(?:^|\/)\.env(?:\.[\w.-]+)?$/;
const EXAMPLE_FILE = /(?:example|sample|template|dist)$/i;
const TEST_FILE = /\.(?:test|spec)\.\w+$|(?:^|\/)(?:__tests__|tests?|fixtures|mocks?|__mocks__)\//i;
const JS_FILE = /\.[cm]?[jt]sx?$/;

const PLACEHOLDER =
  /^(?:x{3,}|\*{3,}|\.{3,}|changeme|change[-_]?me.*|your[-_].*|my[-_](?:secret|password|token|api[-_]?key).*|example.*|placeholder.*|dummy.*|todo.*|none|null|undefined|true|false|string|required|optional|(?:new|current|old|confirm)?[-_]?(?:password|passwd|secret|token|api[-_]?key))$/i;

export const SECRET_RULE_IDS = new Set([
  ...TOKEN_PATTERNS.map((p) => p.id),
  'generic-api-key',
  'hardcoded-password',
  'connection-password',
  'service-role-key',
  'env-secret',
]);

interface SecretMatch {
  ruleId: string;
  severity: FindingDraft['severity'];
  title: string;
  value: string;
  envVar?: string;
  advice?: string;
}

function isPlaceholder(value: string): boolean {
  return PLACEHOLDER.test(value) || /[<>{}]|\$\(|\$[A-Z_]/.test(value) || /^(.)\1+$/.test(value) || /^(?:\/|\.\/|#)/.test(value);
}

/** Looks generated rather than written: long, with both letters and digits. */
function looksRandom(value: string): boolean {
  return value.length >= 16 && /[a-z]/i.test(value) && /\d/.test(value) && new Set(value).size >= 8;
}

function matchLine(file: string, line: string): SecretMatch | null {
  for (const p of TOKEN_PATTERNS) {
    const m = p.regex.exec(line);
    if (m && !/x{8,}|0{12,}/i.test(m[0])) {
      return { ruleId: p.id, severity: p.severity, title: p.title, value: m[0], envVar: p.envVar, advice: p.advice };
    }
  }

  const jwt = JWT.exec(line);
  if (jwt) {
    const payload = Buffer.from(jwt[1], 'base64url').toString('utf8');
    if (/"role"\s*:\s*"service_role"/.test(payload)) {
      return {
        ruleId: 'service-role-key',
        severity: 'critical',
        title: 'Supabase service role key',
        value: jwt[0],
        envVar: 'SUPABASE_SERVICE_ROLE_KEY',
        advice: 'This key ignores every row level security rule. Replace it in Supabase now.',
      };
    }
  }

  // Guesses, not known formats: tests are full of made-up ones.
  const lower: FindingDraft['severity'] = TEST_FILE.test(file) ? 'warning' : 'critical';

  const url = URL_PASSWORD.exec(line);
  if (url && !isPlaceholder(url[1]) && !/^(?:pass|password|postgres|root|secret)$/i.test(url[1]) && !LOCAL_HOST.test(line)) {
    return {
      ruleId: 'connection-password',
      severity: lower,
      title: 'Password inside a connection address',
      value: url[1],
      envVar: 'DATABASE_URL',
    };
  }

  if (ENV_FILE.test(file) && !EXAMPLE_FILE.test(file)) {
    const env = ENV_LINE.exec(line);
    if (env && env[2].length >= 6 && !PUBLIC_ENV.test(env[1]) && !isPlaceholder(env[2])) {
      return {
        ruleId: 'env-secret',
        severity: lower,
        title: 'Secret in a committed .env file',
        value: env[2],
        advice: 'Add the .env file to .gitignore and keep its values in your hosting settings.',
      };
    }
  }

  const trimmed = line.trim();
  if (trimmed.startsWith('//') || trimmed.startsWith('*') || /process\.env|import\.meta\.env|os\.environ/.test(line)) return null;

  for (const [, name, , value] of line.matchAll(ASSIGNMENT)) {
    if (isPlaceholder(value)) continue;
    if (/(?:password|passwd|pwd)$/i.test(name)) {
      if (value.length < 6) continue;
      return { ruleId: 'hardcoded-password', severity: lower, title: 'Hardcoded password', value, envVar: 'PASSWORD' };
    }
    if (looksRandom(value) && !PUBLIC_ENV.test(name)) {
      return { ruleId: 'generic-api-key', severity: lower, title: 'Hardcoded API key or token', value, envVar: 'API_KEY' };
    }
  }
  return null;
}

/** Enough to recognise which key it is, never enough to use it. */
export function maskSecret(value: string): string {
  if (/^-----BEGIN/.test(value)) return value;
  return value.length >= 20 ? `${value.slice(0, 4)}••••••••` : '••••••••';
}

function redactText(file: string, text: string): string {
  return text
    .split('\n')
    .map((line) => {
      let out = line;
      // One line can hold several secrets.
      for (let i = 0; i < 10; i++) {
        const m = matchLine(file, out);
        if (!m || maskSecret(m.value) === m.value) break;
        out = out.split(m.value).join(maskSecret(m.value));
      }
      return out;
    })
    .join('\n');
}

/**
 * Masks secrets in everything a finding stores. A ready-made fix carries the
 * whole file, so it is dropped when that file would still contain a secret.
 */
export function redactFindings<T extends Pick<Finding, 'ruleId' | 'file' | 'snippet' | 'autofix'>>(findings: T[]): T[] {
  const files = new Set(findings.filter((f) => SECRET_RULE_IDS.has(f.ruleId)).map((f) => f.file));
  return findings.map((f) => {
    if (!files.has(f.file)) return f;
    const { autofix } = f;
    const unsafe = autofix && autofix.patchedFile.split('\n').some((line) => matchLine(f.file, line));
    return {
      ...f,
      snippet: redactText(f.file, f.snippet),
      autofix:
        autofix && !unsafe
          ? { ...autofix, originalLine: redactText(f.file, autofix.originalLine), fixedLine: redactText(f.file, autofix.fixedLine) }
          : undefined,
    };
  });
}

/** Hides secrets in text that another rule quotes from `file`. */
export function redactSnippet(file: string, snippet: string): string {
  return redactText(file, snippet);
}

export const secretsRule: ScanRule = {
  id: 'secrets',
  title: 'Secret detection',
  run(ctx) {
    const findings: FindingDraft[] = [];

    for (const file of ctx.listFiles()) {
      if (SKIP_FILES.test(file)) continue;
      const content = ctx.readFile(file);
      if (!content || content.includes('\0')) continue;

      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.length > 5000) continue;
        const match = matchLine(file, line);
        if (!match) continue;

        let autofix: FindingDraft['autofix'];
        const quoted = ['"', "'", '`'].map((q) => `${q}${match.value}${q}`).find((q) => line.includes(q));
        if (quoted && match.envVar && JS_FILE.test(file)) {
          const patched = [...lines];
          patched[i] = line.replace(quoted, () => `process.env.${match.envVar} ?? '' /* moved to env */`);
          autofix = {
            description: `Replace hardcoded value with process.env.${match.envVar}`,
            originalLine: line.trim(),
            fixedLine: patched[i].trim(),
            patchedFile: patched.join('\n'),
          };
        }

        findings.push({
          severity: match.severity,
          ruleId: match.ruleId,
          title: match.title,
          file,
          line: i + 1,
          message:
            match.advice ??
            'Move this value to environment variables, then replace it at the provider: anyone who can read the Git history still has the old one.',
          snippet: line.trim(),
          autofix,
        });
      }
    }

    return findings;
  },
};
