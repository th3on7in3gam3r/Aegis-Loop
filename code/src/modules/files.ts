import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage']);

/** Larger files are generated, bundled or data; reading them only slows a scan down. */
export const MAX_FILE_BYTES = 1_000_000;

/**
 * Every regular file below `rootDir`, as paths relative to it.
 *
 * Repositories are untrusted input. Links are never followed: a link can point
 * at the server's own files, at nothing, or back at its own folder. Directory
 * entries describe the link itself, so nothing outside the root is touched.
 */
export function walkFiles(rootDir: string, dir = rootDir): string[] {
  const files: string[] = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(rootDir, full));
    else if (entry.isFile()) files.push(relative(rootDir, full));
  }

  return files;
}

/**
 * Reads one repository file, or returns null when it is missing, too large, a
 * link, or resolves outside `rootDir`. Checked here as well as in `walkFiles`
 * so a caller with a hand-made path gets the same protection.
 */
export function readRepoFile(rootDir: string, relativePath: string, maxBytes = MAX_FILE_BYTES): string | null {
  if (isAbsolute(relativePath)) return null;
  try {
    const root = realpathSync(rootDir);
    const full = resolve(root, relativePath);
    const stat = lstatSync(full);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    // Resolves links in parent folders too.
    if (realpathSync(full) !== full || !full.startsWith(root + sep)) return null;
    return readFileSync(full, 'utf8');
  } catch {
    return null;
  }
}

export function lineNumberAt(content: string, index: number): number {
  return content.slice(0, index).split('\n').length;
}

export function snippetAround(content: string, index: number, radius = 60): string {
  const start = Math.max(0, index - radius);
  const end = Math.min(content.length, index + radius);
  return content.slice(start, end).trim();
}
