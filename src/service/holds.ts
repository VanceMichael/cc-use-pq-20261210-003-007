import { inspectDesk, policyOf } from '../custody/docket.js';
import { assemble } from '../custody/intake.js';
import { phase, replay, reportMatch, type Desk, type Policy } from '../custody/case.js';
import { fingerprint, identifier, integer, requireWire, stable } from '../wire/bytes.js';
import { MAX_MINUTE, type RequestSlip } from '../wire/event.js';

export interface Review {
  item: string;
  counter: string;
  minute: number;
  phase: 'unsealed' | 'held' | 'dispatched' | 'overdue' | 'collected';
  pickup: 'ready' | 'unclaimed' | 'ambiguous' | 'no-count' | 'absent' | 'transit' | 'closed' | 'unsealed';
  countAge: number | null;
  requests: { id: string; result: string; minutesLeft: number }[];
}

function related(desk: Desk, item: string, requests: RequestSlip[]) {
  return requests.flatMap(request => {
    const report = reportMatch(desk, request, desk.minute);
    if (!report.candidates.some(candidate => candidate.item === item)) {
      return [];
    }
    return [{ id: request.id, result: report.result, minutesLeft: Math.max(0, desk.policy.requestMinutes - (desk.minute - request.minute)) }];
  });
}

function pickupState(
  status: Review['phase'],
  seen: 'seen' | 'absent' | undefined,
  countAge: number | null,
  countLimit: number,
  requests: Review['requests'],
): Review['pickup'] {
  if (status === 'collected') {
    return 'closed';
  }
  if (status === 'unsealed') {
    return 'unsealed';
  }
  if (status === 'dispatched' || status === 'overdue') {
    return 'transit';
  }
  if (seen === 'absent') {
    return 'absent';
  }
  if (!requests.some(request => request.result === 'ready')) {
    return requests.some(request => request.result === 'ambiguous') ? 'ambiguous' : 'unclaimed';
  }
  return countAge !== null && countAge <= countLimit ? 'ready' : 'no-count';
}

export function holdingReview(inputs: readonly Buffer[], policy: Policy, minute: number, counter: string) {
  identifier(counter, 'counter');
  integer(minute, 'review minute', 1, MAX_MINUTE);
  const intake = assemble(inputs);
  const desk = replay(intake, policyOf(policy), minute);
  const requests = [...desk.requests.values()].filter(request => request.counter === counter);
  const reviewed: Review[] = [];
  for (const state of desk.cases.values()) {
    if (state.place !== counter && state.transfer?.to !== counter) {
      continue;
    }
    const status = phase(state, minute);
    const countAge = state.lastCount ? minute - state.lastCount.minute : null;
    const relatedRequests = related(desk, state.id, requests);
    reviewed.push({
      item: state.id,
      counter: state.place,
      minute,
      phase: status,
      pickup: pickupState(status, state.lastCount?.sight, countAge, desk.policy.countMinutes, relatedRequests),
      countAge,
      requests: relatedRequests,
    });
  }
  return {
    counter,
    minute,
    incoming: reviewed.filter(row => row.counter !== counter).map(row => row.item).sort(),
    reviewed: reviewed.sort((left, right) => left.item.localeCompare(right.item, 'en')),
    issues: intake.issues,
  };
}

export function compareCounts(inputs: readonly Buffer[], policy: Policy, earlier: number, later: number, counter: string) {
  identifier(counter, 'counter');
  requireWire(later >= earlier, 'value', 'later review minute precedes earlier minute');
  const before = inspectDesk(inputs, policy, earlier);
  const after = inspectDesk(inputs, policy, later);
  const relevant = new Set<string>();
  for (const item of [...before.cases, ...after.cases]) {
    if (item.counter === counter || item.receiving?.counter === counter) {
      relevant.add(item.item);
    }
  }
  const oldRows = new Map(before.cases.map(row => [row.item, row]));
  const newRows = new Map(after.cases.map(row => [row.item, row]));
  const changes = [...relevant].sort().flatMap(item => {
    const a = oldRows.get(item);
    const b = newRows.get(item);
    const pick = (row: typeof a) => row
      ? { counter: row.counter, phase: row.phase, count: row.lastCount?.sight ?? null, seal: row.seal }
      : null;
    const left = pick(a);
    const right = pick(b);
    if (stable(left) === stable(right)) {
      return [];
    }
    return [{ item, before: left, after: right }];
  });
  const data = { counter, earlier, later, changes, refusals: after.refused.filter(record => relevant.has(record.item) && record.minute > earlier) };
  return { ...data, proof: fingerprint(Buffer.from(stable(data))) };
}
