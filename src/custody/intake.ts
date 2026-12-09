import { fingerprint, requireWire, WireFault } from '../wire/bytes.js';
import type { Event } from '../wire/event.js';
import { inspectRegister, type InspectedRecord } from '../wire/register.js';

export const MAX_PACKETS = 32;
export const MAX_INTAKE_BYTES = 2 * 1024 * 1024;
export const MAX_ADMITTED_EVENTS = 2400;

export interface Origin {
  counter: string;
  packet: string;
  packetDigest: string;
  ordinal: number;
  byteOffset: number;
  eventDigest: string;
}

export interface Entry {
  event: Event;
  origin: Origin;
}

export interface Issue {
  reason: 'invalid-packet' | 'packet-reused' | 'record-damaged' | 'wrong-counter' | 'event-reused' | 'time-conflict';
  packetDigest: string;
  packet?: string;
  counter?: string;
  ordinal?: number;
  event?: string;
  item?: string;
  detail: string;
  at?: number;
}

export interface Intake {
  entries: Entry[];
  issues: Issue[];
  packetDigests: string[];
  exactRetries: number;
  repeatedEvents: number;
}

function issuer(event: Event): string {
  return event.kind === 'dispatch' ? event.from : event.counter;
}

function index<K,V>(items: V[], key: (item: V) => K): Map<K,V[]> {
  const map = new Map<K,V[]>();
  for (const item of items) {
    const label = key(item);
    const group = map.get(label);
    if (group) {
      group.push(item);
    } else {
      map.set(label, [item]);
    }
  }
  return map;
}

function originOf(
  counter: string,
  packet: string,
  packetDigest: string,
  record: InspectedRecord,
): Origin {
  return {
    counter,
    packet,
    packetDigest,
    ordinal: record.ordinal,
    byteOffset: record.at,
    eventDigest: record.actual,
  };
}

function quarantine(entry: Entry, reason: Issue['reason'], detail: string): Issue {
  const { origin, event } = entry;
  return {
    reason,
    packetDigest: origin.packetDigest,
    packet: origin.packet,
    counter: origin.counter,
    ordinal: origin.ordinal,
    at: origin.byteOffset,
    event: event.id,
    item: event.item,
    detail,
  };
}

type Packet = ReturnType<typeof inspectRegister> & { packetDigest: string };

function parsePackets(inputs: readonly Buffer[], issues: Issue[]): {
  parsed: Packet[];
  packetDigests: string[];
  exactRetries: number;
} {
  const distinct = new Map<string, Buffer>();
  for (const raw of inputs) {
    distinct.set(fingerprint(raw), raw);
  }
  const packetDigests = [...distinct.keys()].sort();
  const parsed: Packet[] = [];
  for (const packetDigest of packetDigests) {
    const raw = distinct.get(packetDigest)!;
    try {
      parsed.push({ ...inspectRegister(raw), packetDigest });
    } catch (error) {
      if (!(error instanceof WireFault)) {
        throw error;
      }
      issues.push({ reason: 'invalid-packet', packetDigest, at: error.offset, detail: error.message });
    }
  }
  return { parsed, packetDigests, exactRetries: inputs.length - distinct.size };
}

function entriesOf(packets: Packet[], issues: Issue[]): Entry[] {
  const accepted: Entry[] = [];
  for (const batch of index(packets, packet => `${packet.counter}/${packet.packet}`).values()) {
    if (batch.length !== 1) {
      for (const packet of batch) {
        issues.push({
          reason: 'packet-reused',
          packetDigest: packet.packetDigest,
          packet: packet.packet,
          counter: packet.counter,
          detail: 'one counter reused a packet number for different bytes',
        });
      }
      continue;
    }
    const { counter, packet, packetDigest, records } = batch[0]!;
    for (const record of records) {
      if (record.status === 'damaged') {
        issues.push({
          reason: 'record-damaged',
          packetDigest,
          packet,
          counter,
          ordinal: record.ordinal,
          at: record.fault.offset,
          detail: record.fault.reason,
        });
        continue;
      }
      const entry = { event: record.event, origin: originOf(counter, packet, packetDigest, record) };
      if (issuer(record.event) !== counter) {
        issues.push(quarantine(entry, 'wrong-counter', 'record was issued at a different counter'));
      } else {
        accepted.push(entry);
      }
    }
  }
  return accepted;
}

function uniqueEvents(entries: Entry[], issues: Issue[]): {
  ordered: Entry[];
  repeatedEvents: number;
} {
  const unique: Entry[] = [];
  let repeatedEvents = 0;
  for (const group of index(entries, entry => entry.event.id).values()) {
    const first = group[0]!;
    if (group.some(entry => entry.origin.eventDigest !== first.origin.eventDigest)) {
      for (const entry of group) {
        issues.push(quarantine(entry, 'event-reused', 'identical event number has conflicting record bytes'));
      }
    } else {
      unique.push(first);
      repeatedEvents += group.length - 1;
    }
  }
  const ordered: Entry[] = [];
  for (const group of index(unique, entry => `${entry.event.item}/${entry.event.minute}`).values()) {
    if (group.length === 1) {
      ordered.push(group[0]!);
    } else {
      for (const entry of group) {
        issues.push(quarantine(entry, 'time-conflict', 'events for this item lack a unique order at the same minute'));
      }
    }
  }
  ordered.sort((a,b) => a.event.minute - b.event.minute || compare(a.event.id, b.event.id));
  return { ordered, repeatedEvents };
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a === b ? 0 : 1;
}

export function assemble(inputs: readonly Buffer[]): Intake {
  requireWire(inputs.length >= 1 && inputs.length <= MAX_PACKETS, 'limit', 'register packet count out of range');
  const total = inputs.reduce((size, raw) => size + raw.length, 0);
  requireWire(total <= MAX_INTAKE_BYTES, 'limit', 'intake byte budget exceeded');
  const issues: Issue[] = [];
  const { parsed, packetDigests, exactRetries } = parsePackets(inputs, issues);
  const entries = entriesOf(parsed, issues);
  requireWire(entries.length <= MAX_ADMITTED_EVENTS, 'limit', 'admitted event budget exceeded');
  const { ordered, repeatedEvents } = uniqueEvents(entries, issues);
  return { entries: ordered, issues, packetDigests, exactRetries, repeatedEvents };
}
