import { lstat, readdir } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

/**
 * Expands operator-supplied paths into the regular packet files that make up
 * one day. Directories are walked recursively (morning/afternoon sub-folders
 * are common at handover). The review state directory itself is never scanned,
 * so the checkpoint database and reports cannot be mistaken for originals.
 * Symlinks are kept as explicit paths so the wire reader can reject them with
 * a located diagnosis instead of silently following them.
 */
export async function expandInputPaths(paths: readonly string[], stateDir: string): Promise<string[]> {
  const stateRoot = resolve(stateDir);
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (path: string): void => {
    if (!seen.has(path)) {
      seen.add(path);
      out.push(path);
    }
  };
  for (const raw of paths) {
    const path = resolve(raw);
    let entry;
    try {
      entry = await lstat(path);
    } catch {
      // Missing paths are retained so ingestion records a located failure.
      push(path);
      continue;
    }
    if (entry.isDirectory()) {
      await walk(path, stateRoot, push);
    } else {
      push(path);
    }
  }
  return out;
}

async function walk(directory: string, stateRoot: string, push: (path: string) => void): Promise<void> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    push(directory);
    return;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (path === stateRoot || path.startsWith(stateRoot + sep)) {
      continue;
    }
    if (entry.isDirectory()) {
      await walk(path, stateRoot, push);
    } else if (entry.isFile()) {
      push(path);
    } else if (entry.isSymbolicLink()) {
      push(path);
    }
  }
}
