import { inspectDesk, policyOf } from '../custody/docket.js';
import type { Policy } from '../custody/case.js';
import { MAX_INTAKE_BYTES, MAX_PACKETS } from '../custody/intake.js';
import { digestText, fingerprint, identifier, integer, matchesSum, Reader, requireWire, stable, sum, Writer } from '../wire/bytes.js';
import { MAX_MINUTE } from '../wire/event.js';
import { MAX_REGISTER_BYTES } from '../wire/register.js';

const MAX_WITNESS_BYTES = MAX_INTAKE_BYTES + MAX_PACKETS * 36 + 1024;

interface Request {
  item: string;
  minute: number;
  policy: Policy;
}

interface Collection {
  item: string;
  minute: number;
  pickup: string;
  counter: string;
  seal: string;
  provenance: string;
  inspection: string;
}

export function caseEvidence(
  packets: readonly Buffer[],
  request: Request,
): Collection {
  const desk = inspectDesk(packets, request.policy, request.minute);
  const state = desk.cases.find(item => item.item === request.item);
  requireWire(state?.phase === 'collected' && state.collectionEvent && state.seal, 'value', 'item has no accepted pickup at this minute');
  return {
    item: state.item,
    minute: request.minute,
    pickup: state.collectionEvent,
    counter: state.counter,
    seal: state.seal,
    provenance: fingerprint(Buffer.from(stable(state.history))),
    inspection: fingerprint(Buffer.from(stable(desk))),
  };
}

function requestOf(input: Request): Request {
  return {
    item: identifier(input.item, 'item'),
    minute: integer(input.minute, 'review minute', 1, MAX_MINUTE),
    policy: policyOf(input.policy),
  };
}

function mark(writer: Writer, value: string, label: string): Writer {
  return writer.bytes(Buffer.from(digestText(value, label), 'hex'));
}

export function sealWitness(inputs: readonly Buffer[], input: Request): Buffer {
  const request = requestOf(input);
  const collection = caseEvidence(inputs, request);
  requireWire(inputs.every(raw => raw.length <= MAX_REGISTER_BYTES), 'limit', 'witness includes an oversized original packet');
  const writer = new Writer(MAX_WITNESS_BYTES - 32);
  writer.bytes(Buffer.from('WIT1'))
    .string(request.item, 32, 'item')
    .u32(request.minute, 'review minute')
    .u8(request.policy.minimumMarks, 'minimum marks')
    .u16(request.policy.requestMinutes, 'request minutes')
    .u16(request.policy.countMinutes, 'count minutes')
    .u16(request.policy.transferMinutes, 'transfer minutes')
    .string(collection.pickup, 32, 'pickup')
    .string(collection.counter, 32, 'counter')
    .string(collection.seal, 32, 'seal');
  mark(writer, collection.provenance, 'provenance fingerprint');
  mark(writer, collection.inspection, 'inspection fingerprint');
  writer.u8(inputs.length, 'packet count');
  for (const raw of inputs) {
    writer.u32(raw.length, 'original length').bytes(sum(raw)).bytes(raw);
  }
  const content = writer.finish();
  return Buffer.concat([content, sum(content)]);
}

function readRequest(reader: Reader): Request {
  const item = reader.string(32, 'item');
  const minute = reader.u32('review minute');
  const policy = {
    minimumMarks: reader.u8('minimum marks'),
    requestMinutes: reader.u16('request minutes'),
    countMinutes: reader.u16('count minutes'),
    transferMinutes: reader.u16('transfer minutes'),
  };
  return requestOf({ item, minute, policy });
}

function readCollection(reader: Reader, request: Request): Collection {
  return {
    item: request.item,
    minute: request.minute,
    pickup: identifier(reader.string(32, 'pickup'), 'pickup'),
    counter: identifier(reader.string(32, 'counter'), 'counter'),
    seal: identifier(reader.string(32, 'seal'), 'seal'),
    provenance: reader.bytes(32, 'provenance fingerprint').toString('hex'),
    inspection: reader.bytes(32, 'inspection fingerprint').toString('hex'),
  };
}

function originals(reader: Reader): Buffer[] {
  const count = reader.u8('packet count');
  requireWire(count >= 1 && count <= MAX_PACKETS, 'limit', 'witness packet count out of range', reader.absoluteOffset - 1);
  const packets: Buffer[] = [];
  let budget = MAX_INTAKE_BYTES;
  for (let index = 0; index < count; index++) {
    const size = reader.u32('original length');
    requireWire(size <= budget && size <= MAX_REGISTER_BYTES, 'limit', 'witness original byte budget exceeded', reader.absoluteOffset - 4);
    budget -= size;
    const expected = reader.bytes(32, 'original fingerprint');
    const start = reader.absoluteOffset;
    const raw = reader.bytes(size, 'original packet');
    requireWire(matchesSum(raw, expected), 'integrity', 'witness original fingerprint mismatch', start);
    packets.push(raw);
  }
  return packets;
}

export function openWitness(raw: Buffer) {
  requireWire(raw.length <= MAX_WITNESS_BYTES, 'limit', 'witness byte budget exceeded');
  requireWire(raw.length > 32, 'truncated', 'witness checksum is missing');
  const content = raw.subarray(0, -32);
  requireWire(matchesSum(content, raw.subarray(-32)), 'integrity', 'witness bundle failed its checksum', content.length);
  const reader = new Reader(content);
  reader.magic('WIT1');
  const request = readRequest(reader);
  const claimed = readCollection(reader, request);
  const packets = originals(reader);
  reader.finish();
  const observed = caseEvidence(packets, request);
  requireWire(stable(claimed) === stable(observed), 'integrity', 'witness claim differs from replay');
  return {
    verified: true,
    receipt: observed,
    packetDigests: packets.map(fingerprint),
  };
}
