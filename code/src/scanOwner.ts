import type { ScanResult } from './types.js';

/**
 * Who a scan belongs to, as stored in `ScanResult.userLogin`.
 *
 * People sign in to Aegis with GitHub, so a plain value is a GitHub login.
 * Names on another Git server are a different set of people: "sam" on a
 * private Forgejo is not "sam" on GitHub. Those get a provider prefix, and
 * since GitHub logins cannot contain ":", nobody can sign in as one.
 */
export function scanOwner(provider: string | undefined, login: string): string {
  if (!login) return '';
  return !provider || provider === 'github' ? login : `${provider}:${login}`;
}

/** Corrects scans saved before owners were prefixed. True when it changed one. */
export function repairScanOwner(scan: ScanResult, forgejoOrigin: string): boolean {
  if (!scan.userLogin || scan.userLogin.includes(':')) return false;
  let provider = scan.provider;
  if (!provider && forgejoOrigin && scan.pullRequest?.url) {
    try {
      if (new URL(scan.pullRequest.url).origin === new URL(forgejoOrigin).origin) provider = 'forgejo';
    } catch {
      return false;
    }
  }
  const owner = scanOwner(provider, scan.userLogin);
  if (owner === scan.userLogin) return false;
  scan.userLogin = owner;
  return true;
}
