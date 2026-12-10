import { createHash } from 'node:crypto';
import type { Hash } from 'node:crypto';

/**
 * Deterministic canonical fingerprint with sorted object keys. Unlike
 * `stable()` it streams every token into the hash instead of building a deep
 * clone and a full JSON string, so signing a day report with hundreds of
 * thousands of records stays within the memory budget.
 */
export function canonicalFingerprint(value: unknown): string {
  const hash = createHash('sha256');
  writeCanonical(hash, value);
  return hash.digest('hex');
}

function writeString(hash: Hash, value: string): void {
  hash.update(JSON.stringify(value));
}

function writeCanonical(hash: Hash, value: unknown): void {
  if (value === null) {
    hash.update('null');
    return;
  }
  const type = typeof value;
  if (type === 'string') {
    writeString(hash, value as string);
    return;
  }
  if (type === 'number') {
    hash.update(Number.isFinite(value as number) ? JSON.stringify(value) : 'null');
    return;
  }
  if (type === 'boolean') {
    hash.update(value ? 'true' : 'false');
    return;
  }
  if (type === 'undefined') {
    hash.update('null');
    return;
  }
  if (Array.isArray(value)) {
    hash.update('[');
    for (let index = 0; index < value.length; index++) {
      if (index > 0) {
        hash.update(',');
      }
      writeCanonical(hash, value[index]);
    }
    hash.update(']');
    return;
  }
  if (type === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    hash.update('{');
    for (let index = 0; index < keys.length; index++) {
      if (index > 0) {
        hash.update(',');
      }
      writeString(hash, keys[index]!);
      hash.update(':');
      writeCanonical(hash, record[keys[index]!]);
    }
    hash.update('}');
    return;
  }
  throw new Error(`cannot canonicalize value of type ${type}`);
}
