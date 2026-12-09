import { createHash, timingSafeEqual } from 'node:crypto';
import { TextDecoder } from 'node:util';

export type FaultKind = 'limit' | 'truncated' | 'framing' | 'integrity' | 'schema' | 'value' | 'trailing';

export class WireFault extends Error {
  constructor(
    readonly kind: FaultKind,
    message: string,
    readonly offset: number,
  ) {
    super(message);
    this.name = 'WireFault';
  }
}

export function requireWire(
  condition: unknown,
  kind: FaultKind,
  message: string,
  offset = 0,
): asserts condition {
  if (!condition) {
    throw new WireFault(kind, message, offset);
  }
}

export function sum(raw: Uint8Array): Buffer {
  return createHash('sha256').update(raw).digest();
}

export function fingerprint(raw: Uint8Array): string {
  return sum(raw).toString('hex');
}

export function matchesSum(raw: Uint8Array, expected: Uint8Array): boolean {
  return expected.byteLength === 32 && timingSafeEqual(sum(raw), expected);
}

export function integer(value: unknown, label: string, low: number, high: number): number {
  requireWire(
    typeof value === 'number' && Number.isSafeInteger(value) && value >= low && value <= high,
    'value',
    `${label} must be an integer from ${low} to ${high}`,
  );
  return value;
}

export function identifier(value: unknown, label: string): string {
  requireWire(typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value), 'value', `invalid ${label}`);
  return value;
}

export function digestText(value: unknown, label: string): string {
  requireWire(typeof value === 'string' && /^[0-9a-f]{64}$/.test(value), 'value', `invalid ${label}`);
  return value;
}

export function text(value: unknown, maximum: number, label: string): string {
  requireWire(
    typeof value === 'string' && value.length > 0 && value === value.normalize('NFC') && !/[\p{Cc}\p{Cs}]/u.test(value),
    'value', `invalid ${label}`,
  );
  requireWire(Buffer.byteLength(value) <= maximum, 'limit', `${label} is too long`);
  return value;
}

export function stable(value: unknown): string {
  function ordered(input: unknown): unknown {
    if (Array.isArray(input)) {
      return input.map(ordered);
    }
    if (input && typeof input === 'object') {
      return Object.fromEntries(Object.entries(input)
        .sort(([left], [right]) => left < right ? -1 : left === right ? 0 : 1)
        .map(([key, entry]) => [key, ordered(entry)]));
    }
    return input;
  }
  return JSON.stringify(ordered(value));
}

export class Reader {
  offset = 0;

  constructor(readonly buffer: Buffer, readonly origin = 0) {}

  get absoluteOffset(): number {
    return this.origin + this.offset;
  }

  get remaining(): number {
    return this.buffer.length - this.offset;
  }

  bytes(count: number, label: string): Buffer {
    const start = this.offset;
    requireWire(count >= 0 && count <= this.remaining, 'truncated', `${label} is incomplete`, this.absoluteOffset);
    this.offset += count;
    return this.buffer.subarray(start, this.offset);
  }

  u8(label: string): number {
    return this.bytes(1, label).readUInt8();
  }

  u16(label: string): number {
    return this.bytes(2, label).readUInt16BE();
  }

  u32(label: string): number {
    return this.bytes(4, label).readUInt32BE();
  }

  string(maximum: number, label: string): string {
    const length = this.u8(`${label} length`);
    const start = this.absoluteOffset;
    requireWire(length <= maximum, 'limit', `${label} is too long`, start);
    const raw = this.bytes(length, label);
    let value: string;
    try {
      value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
    } catch {
      throw new WireFault('value', `${label} contains invalid UTF-8`, start);
    }
    if (value.startsWith('\uFEFF')) {
      throw new WireFault('value', `${label} contains a byte-order mark`, start);
    }
    try {
      return text(value, maximum, label);
    } catch (error) {
      if (!(error instanceof WireFault)) {
        throw error;
      }
      throw new WireFault(error.kind, error.message, start);
    }
  }

  magic(expected: string): void {
    const start = this.absoluteOffset;
    const actual = this.bytes(expected.length, 'format marker');
    requireWire(actual.equals(Buffer.from(expected, 'ascii')), 'framing', 'unexpected format marker', start);
  }

  finish(): void {
    requireWire(this.remaining === 0, 'trailing', 'unexpected trailing bytes', this.absoluteOffset);
  }
}

export class Writer {
  private readonly parts: Buffer[] = [];
  private total = 0;

  constructor(readonly capacity: number) {}

  bytes(value: Buffer): this {
    requireWire(value.length <= this.capacity - this.total, 'limit', 'encoded byte budget exceeded', this.total);
    this.total += value.length;
    this.parts.push(value);
    return this;
  }

  u8(value: number, label: string): this {
    return this.bytes(Buffer.of(integer(value, label, 0, 0xff)));
  }

  u16(value: number, label: string): this {
    const raw = Buffer.allocUnsafe(2);
    raw.writeUInt16BE(integer(value, label, 0, 0xffff));
    return this.bytes(raw);
  }

  u32(value: number, label: string): this {
    const raw = Buffer.allocUnsafe(4);
    raw.writeUInt32BE(integer(value, label, 0, 0xffffffff));
    return this.bytes(raw);
  }

  string(value: string, maximum: number, label: string): this {
    requireWire(!value.startsWith('\uFEFF'), 'value', `${label} starts with a byte-order mark`);
    const raw = Buffer.from(text(value, maximum, label), 'utf8');
    return this.u8(raw.length, `${label} length`).bytes(raw);
  }

  finish(): Buffer {
    return Buffer.concat(this.parts, this.total);
  }
}
