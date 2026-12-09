import { constants } from 'node:fs';
import { lstat, open, realpath, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, resolve } from 'node:path';
import { Reader, requireWire } from '../wire/bytes.js';

export async function boundedInput(path: string, maximum: number): Promise<Buffer> {
  const entry = await lstat(path);
  requireWire(entry.isFile() && !entry.isSymbolicLink(), 'value', 'expected a regular local input');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    requireWire(info.isFile() && info.ino === entry.ino && info.dev === entry.dev, 'value', 'input changed while opening');
    requireWire(info.size <= maximum, 'limit', 'local input exceeds its byte budget');
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const section = await handle.read(bytes, offset, bytes.length - offset, offset);
      requireWire(section.bytesRead > 0, 'truncated', 'local input changed while reading', offset);
      offset += section.bytesRead;
    }
    const final = await handle.stat();
    requireWire(final.size === info.size && final.mtimeMs === info.mtimeMs, 'value', 'local input changed while reading');
    return bytes;
  } finally {
    await handle.close();
  }
}

export async function jsonInput(path: string, maximum: number): Promise<unknown> {
  const raw = await boundedInput(path, maximum);
  const reader = new Reader(raw);
  const utf8 = new TextDecoder('utf8', { fatal: true }).decode(reader.bytes(raw.length, 'JSON document'));
  return JSON.parse(utf8);
}

export async function writeOutput(path: string, data: Buffer): Promise<void> {
  const home = await realpath(dirname(resolve(path)));
  const file = resolve(home, basename(path));
  const temporary = resolve(home, '.counter-' + randomUUID() + '.tmp');
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    });
  }
}
