import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { once } from 'node:events';
import { dirname, resolve } from 'node:path';
import type { WriteStream } from 'node:fs';

const FLUSH_CHARS = 64 * 1024;

/**
 * Streaming JSON writer with a bounded pending buffer and explicit
 * backpressure. Serialization is async and flushes ~64 KiB blocks; unlike a
 * synchronous recursive `stream.write` of every token, it never queues the
 * whole document in the process.
 */
class BlockWriter {
  private buffer = '';
  private pending: Promise<void> = Promise.resolve();

  constructor(private readonly stream: WriteStream) {}

  async chunk(text: string): Promise<void> {
    this.buffer += text;
    if (this.buffer.length >= FLUSH_CHARS) {
      await this.flush();
    }
  }

  async flush(): Promise<void> {
    if (this.buffer.length === 0) {
      return;
    }
    const block = this.buffer;
    this.buffer = '';
    // Serialize flushes so blocks stay ordered even when several awaits race.
    this.pending = this.pending.then(() => this.writeBlock(block));
    await this.pending;
  }

  private writeBlock(block: string): Promise<void> {
    return new Promise((resolvePromise, reject) => {
      const okay = this.stream.write(block, error => {
        if (error) {
          reject(error);
        } else {
          resolvePromise();
        }
      });
      if (okay) {
        // The callback fires after the block is handed to the OS; additionally
        // wait for drain when the kernel buffer is saturated.
        return;
      }
      this.stream.once('drain', () => resolvePromise());
      this.stream.once('error', reject);
    });
  }

  async finish(): Promise<void> {
    await this.flush();
    this.stream.end();
    await once(this.stream, 'finish');
  }
}

async function serializeJson(writer: BlockWriter, value: unknown): Promise<void> {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    await writer.chunk(JSON.stringify(value));
    return;
  }
  if (typeof value === 'string') {
    await writer.chunk(JSON.stringify(value));
    return;
  }
  if (typeof value === 'undefined') {
    await writer.chunk('null');
    return;
  }
  if (Array.isArray(value)) {
    await writer.chunk('[');
    for (let index = 0; index < value.length; index++) {
      if (index > 0) {
        await writer.chunk(',');
      }
      await serializeJson(writer, value[index]);
    }
    await writer.chunk(']');
    return;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    await writer.chunk('{');
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index]!;
      if (index > 0) {
        await writer.chunk(',');
      }
      await writer.chunk(JSON.stringify(key));
      await writer.chunk(':');
      await serializeJson(writer, record[key]);
    }
    await writer.chunk('}');
    return;
  }
  throw new Error(`cannot serialize value of type ${typeof value}`);
}

/**
 * Writes a JSON document atomically (temp file + fsync + rename). The value is
 * traversed with bounded write buffers, so a report much larger than the
 * memory budget does not create a full JSON string or an unbounded write queue.
 */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const target = resolve(path);
  const directory = dirname(target);
  const temporary = `${directory}/.counter-day-${randomUUID()}.tmp`;
  const stream = createWriteStream(temporary, { mode: 0o600, flags: 'wx' });
  const writer = new BlockWriter(stream);
  try {
    await serializeJson(writer, value);
    await writer.finish();
    const handle = await open(temporary, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, target);
    const directoryHandle = await open(directory, 'r');
    try {
      await directoryHandle.sync();
    } finally {
      await directoryHandle.close();
    }
  } catch (error) {
    stream.destroy();
    await unlink(temporary).catch((reason: NodeJS.ErrnoException) => {
      if (reason.code !== 'ENOENT') {
        throw reason;
      }
    });
    throw error;
  }
}
