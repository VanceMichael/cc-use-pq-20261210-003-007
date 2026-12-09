import { identifier, integer, requireWire } from '../wire/bytes.js';
import { MAX_MINUTE } from '../wire/event.js';
import { assemble } from './intake.js';
import { phase, replay, reportMatch, type CaseState, type Desk, type Policy } from './case.js';

export const DEFAULT_POLICY: Readonly<Policy> = Object.freeze({
  minimumMarks: 2,
  requestMinutes: 90,
  countMinutes: 15,
  transferMinutes: 120,
});

export function policyOf(input: unknown): Policy {
  requireWire(input && typeof input === 'object' && !Array.isArray(input), 'schema', 'expected a desk policy object');
  const fields = input as Record<string, unknown>;
  requireWire(
    Object.keys(fields).length === 4 && Object.keys(fields).every(key => Object.hasOwn(DEFAULT_POLICY, key)),
    'schema',
    'desk policy fields differ from the contract',
  );
  return {
    minimumMarks: integer(fields.minimumMarks, 'matching marks required', 1, 6),
    requestMinutes: integer(fields.requestMinutes, 'request validity', 1, 1440),
    countMinutes: integer(fields.countMinutes, 'count validity', 1, 1440),
    transferMinutes: integer(fields.transferMinutes, 'dispatch limit', 1, 1440),
  };
}

function describe(state: CaseState, minute: number) {
  return {
    item: state.id,
    phase: phase(state, minute),
    counter: state.place,
    seal: state.seal,
    family: state.found.family,
    color: state.found.color,
    collectionEvent: state.collected?.id ?? null,
    receiving: state.transfer ? { counter: state.transfer.to, latestMinute: state.transfer.until } : null,
    lastCount: state.lastCount ? { minute: state.lastCount.minute, sight: state.lastCount.sight } : null,
    history: state.evidence.map(({ event, origin }) => ({ id: event.id, kind: event.kind, minute: event.minute, origin })),
  };
}

function inventory(desk: Desk) {
  const counters: Record<string, { held: number; unsealed: number; inTransit: number; overdue: number; absent: number; collected: number }> = Object.create(null);
  for (const item of desk.cases.values()) {
    const row = counters[item.place] ??= { held: 0, unsealed: 0, inTransit: 0, overdue: 0, absent: 0, collected: 0 };
    switch (phase(item, desk.minute)) {
      case 'collected':
        row.collected++;
        break;
      case 'unsealed':
        row.unsealed++;
        break;
      case 'held':
        row.held++;
        if (item.lastCount?.sight === 'absent') {
          row.absent++;
        }
        break;
      case 'dispatched':
        row.inTransit++;
        break;
      case 'overdue':
        row.overdue++;
        break;
    }
  }
  return counters;
}

export function inspectDesk(inputs: readonly Buffer[], policy: Policy, minute: number) {
  integer(minute, 'review minute', 1, MAX_MINUTE);
  const intake = assemble(inputs);
  const desk = replay(intake, policyOf(policy), minute);
  return {
    minute,
    cases: [...desk.cases.values()].map(state => describe(state, minute)).sort((a,b) => a.item < b.item ? -1 : a.item === b.item ? 0 : 1),
    refused: desk.refusals,
    intakeIssues: intake.issues,
    packetDigests: intake.packetDigests,
    exactRetries: intake.exactRetries,
    repeatedEvents: intake.repeatedEvents,
    inventory: inventory(desk),
  };
}

export function matchAt(inputs: readonly Buffer[], policy: Policy, minute: number, requestId: string) {
  integer(minute, 'review minute', 1, MAX_MINUTE);
  identifier(requestId, 'request id');
  const intake = assemble(inputs);
  const desk = replay(intake, policyOf(policy), minute);
  const request = desk.requests.get(requestId);
  requireWire(request, 'value', 'request is absent at the review minute');
  return reportMatch(desk, request, minute);
}
