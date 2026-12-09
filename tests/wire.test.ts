import assert from 'node:assert/strict';
import test from 'node:test';
import { fingerprint, Reader, sum, WireFault, Writer } from '../src/wire/bytes.js';
import { decodeEvent, encodeEvent, MAX_EVENT_BYTES, parseEvent } from '../src/wire/event.js';
import { inspectRegister, MAX_EVENTS, MAX_REGISTER_BYTES, packRegister } from '../src/wire/register.js';
import { counted, dispatched, found, packAt, pickup, received, request, sealed } from '../examples/fixtures.js';

const fault = (kind: string) => (error: unknown): boolean => error instanceof WireFault && error.kind === kind;
const original = () => packAt('foyer', 'feed', found, sealed, dispatched);
const headerEnd = () => inspectRegister(original()).records[0]!.at - 32;
const directory = 4 + 1 + 'foyer'.length + 1 + 'feed'.length + 2 + 4;

function directoryChange(update: (copy: Buffer) => void): Buffer {
  const copy = original();
  update(copy);
  sum(copy.subarray(0, headerEnd())).copy(copy, headerEnd());
  return copy;
}

test('every event type has a stable binary roundtrip', () => {
  for (const event of [found, sealed, dispatched, received, request, counted, pickup()]) {
    const raw = encodeEvent(event);
    const decoded = decodeEvent(raw);
    assert.deepEqual(decoded, event);
    assert.deepEqual(encodeEvent(decoded), raw);
    assert.match(fingerprint(raw), /^[0-9a-f]{64}$/);
  }
});

test('the envelope binds each extent and the decoding offsets', () => {
  const raw = original();
  const inspection = inspectRegister(raw);
  assert.equal(inspection.packet, 'feed');
  assert.equal(inspection.counter, 'foyer');
  assert.equal(inspection.length, raw.length);
  assert.deepEqual(inspection.records.map(item => item.ordinal), [1, 2, 3]);
  assert.equal(inspection.records[0]!.at, headerEnd() + 32);
  for (let index = 0; index < inspection.records.length; index++) {
    const record = inspection.records[index]!;
    assert.equal(record.status, 'usable');
    const next = inspection.records[index + 1];
    if (next) {
      assert.equal(record.at + record.length, next.at);
    }
    assert.equal(record.actual, fingerprint(raw.subarray(record.at, record.at + record.length)));
    assert.equal(record.declared, record.actual);
  }
  const final = inspection.records.at(-1)!;
  assert.equal(final.at + final.length, raw.length);
});

test('broken payload stays local to the declared record', () => {
  const raw = original();
  const middle = inspectRegister(raw).records[1]!;
  raw[middle.at + 1]! ^= 8;
  const inspection = inspectRegister(raw);
  const damaged = inspection.records[1]!;
  assert.deepEqual(inspection.records.map(record => record.status), ['usable', 'damaged', 'usable']);
  assert.notEqual(damaged.actual, damaged.declared);
  assert.equal(damaged.status, 'damaged');
  assert.equal(damaged.fault.kind, 'integrity');
  assert.equal(damaged.fault.offset, middle.at);
  assert.equal(inspection.records[2]!.actual, fingerprint(encodeEvent(dispatched)));
});

test('a digest-correct record with an unsupported tag is reported locally', () => {
  const raw = original();
  const last = inspectRegister(raw).records[2]!;
  raw[last.at] = 255;
  const offset = directory + 2 * 38 + 6;
  sum(raw.subarray(last.at, last.at + last.length)).copy(raw, offset);
  sum(raw.subarray(0, headerEnd())).copy(raw, headerEnd());
  const inspection = inspectRegister(raw);
  const affected = inspection.records[2]!;
  assert.equal(affected.status, 'damaged');
  assert.equal(affected.fault.kind, 'schema');
  assert.equal(affected.actual, affected.declared);
  assert.deepEqual(inspection.records.map(record => record.status), ['usable', 'usable', 'damaged']);
  assert.equal(affected.fault.offset, last.at);
});

test('a signed directory still must not contain a gap or overlap', () => {
  const gap = directoryChange(raw => raw.writeUInt32BE(1, directory));
  const overlap = directoryChange(raw => raw.writeUInt32BE(0, directory + 38));
  assert.throws(() => inspectRegister(gap), fault('framing'));
  assert.throws(() => inspectRegister(overlap), fault('framing'));
  const large = directoryChange(raw => raw.writeUInt16BE(MAX_EVENT_BYTES + 1, directory + 4));
  assert.throws(() => inspectRegister(large), fault('limit'));
  const zero = directoryChange(raw => raw.writeUInt16BE(0, directory + 4));
  assert.throws(() => inspectRegister(zero), fault('limit'));
});

test('packet integrity does not depend on guessing at truncation or trailer bytes', () => {
  const good = original();
  const trimmed = good.subarray(0, -1);
  const added = Buffer.concat([good, Buffer.of(0)]);
  assert.throws(() => inspectRegister(trimmed), fault('truncated'));
  assert.throws(() => inspectRegister(added), fault('trailing'));
  const badDigest = Buffer.from(good);
  badDigest[headerEnd()]! ^= 1;
  assert.throws(() => inspectRegister(badDigest), fault('integrity'));
  const unknown = Buffer.from(good);
  unknown[3] = '2'.charCodeAt(0);
  assert.throws(() => inspectRegister(unknown), fault('framing'));
});

test('budgets are enforced before decoding payload data', () => {
  assert.throws(() => packRegister('foyer', 'feed', []), fault('limit'));
  assert.throws(() => packRegister('foyer', 'feed', Array(MAX_EVENTS + 1).fill(found)), fault('limit'));
  assert.throws(() => inspectRegister(Buffer.alloc(MAX_REGISTER_BYTES + 1)), fault('limit'));
  assert.throws(() => decodeEvent(Buffer.alloc(MAX_EVENT_BYTES + 1)), fault('limit'));
  const count = directoryChange(raw => raw.writeUInt16BE(MAX_EVENTS + 1, directory - 6));
  assert.throws(() => inspectRegister(count), fault('limit'));
});

test('text encoding rejects alternate byte forms and invalid boundaries', () => {
  for (const value of ['e\u0301', '\uFEFFfield', '\u0000', '\uD800']) {
    assert.throws(() => new Writer(80).string(value, 44, 'mark'), fault('value'));
  }
  const seq = Buffer.of(2, 0xc0, 0xaf);
  const reader = new Reader(seq, 300);
  assert.throws(() => reader.string(6, 'mark'), error => {
    assert.ok(error instanceof WireFault);
    assert.equal(error.offset, 301);
    return error.kind === 'value';
  });
  assert.throws(() => new Reader(Buffer.of(3, 0, 0)).string(5, 'mark'), fault('truncated'));
  const good = new Writer(10).string('铜扣', 6, 'mark').finish();
  assert.equal(good[0], 6);
  assert.equal(new Reader(good).string(6, 'mark'), '铜扣');
  assert.throws(() => new Writer(10).string('铜扣', 5, 'mark'), fault('limit'));
});

test('schema rejects wrong type, unknown fields, repeated marks and misleading bounds', () => {
  assert.throws(() => parseEvent({ ...found, spare: true }), fault('schema'));
  assert.throws(() => parseEvent({ ...found, id: 'UPPER' }), fault('value'));
  assert.throws(() => parseEvent({ ...found, marks: ['same', 'same'] }), fault('value'));
  assert.throws(() => parseEvent({ ...found, marks: [' same'] }), fault('value'));
  assert.throws(() => parseEvent({ ...found, marks: [] }), fault('limit'));
  assert.throws(() => parseEvent({ ...dispatched, until: dispatched.minute }), fault('value'));
  assert.throws(() => parseEvent({ ...dispatched, to: dispatched.from }), fault('value'));
  assert.throws(() => parseEvent({ ...counted, sight: 'unknown' }), fault('value'));
  assert.throws(() => parseEvent({ ...pickup(), report: 'abc' }), fault('value'));
});

test('valid event body cannot have an ignored suffix', () => {
  const event = encodeEvent(sealed);
  assert.throws(() => decodeEvent(Buffer.concat([event, Buffer.from('extra')])), fault('trailing'));
  const validCount = encodeEvent(counted);
  validCount[validCount.length - 1] = 3;
  assert.throws(() => decodeEvent(validCount), fault('schema'));
  const empty = new Reader(Buffer.alloc(0), 99);
  assert.throws(() => empty.u16('offset'), error => {
    assert.ok(error instanceof WireFault);
    assert.equal(error.offset, 99);
    return error.kind === 'truncated';
  });
});
