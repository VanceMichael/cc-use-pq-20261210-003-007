import { fingerprint, stable } from '../wire/bytes.js';
import type { Collect, Dispatch, Event, Found, Receive, RequestSlip, Counted, Sealed } from '../wire/event.js';
import type { Entry, Intake, Origin } from './intake.js';

export interface Policy {
  minimumMarks: number;
  requestMinutes: number;
  countMinutes: number;
  transferMinutes: number;
}

export interface CustodyState {
  id: string;
  found: Found;
  place: string;
  seal: string | null;
  transfer: Dispatch | null;
  collected: Collect | null;
  lastCount: Counted | null;
}

export interface CaseState extends CustodyState {
  evidence: Entry[];
}

/** Minimal universe needed by the matching and transition rules. */
export interface MatchUniverse<S extends CustodyState = CustodyState> {
  policy: Policy;
  cases: Map<string, S>;
  requests: Map<string, RequestSlip>;
  /**
   * Optional scaled-replay index returning states that share the request's
   * counter/family/color key. When absent the rules scan every case, which is
   * the exact in-memory replay behaviour.
   */
  candidateStates?: (request: RequestSlip) => Iterable<S>;
  /** Optional seal -> owner index used by large disk-backed replays. */
  sealIndex?: Map<string, S>;
}

export interface Refusal {
  id: string;
  item: string;
  minute: number;
  reason: string;
  origin: Origin;
}

export interface Candidate {
  item: string;
  counter: string;
  matchingMarks: number;
  qualifies: boolean;
  hold: 'in-transit' | 'not-sealed' | 'absence' | 'none';
}

export interface MatchReport {
  request: string;
  minute: number;
  result: 'ready' | 'expired' | 'ambiguous' | 'no-match' | 'hold';
  candidates: Candidate[];
  item: string | null;
  proof: string;
}

export interface Desk {
  policy: Policy;
  cases: Map<string, CaseState>;
  requests: Map<string, RequestSlip>;
  refusals: Refusal[];
  minute: number;
}

export function emptyDesk(policy: Policy, minute: number): Desk {
  return { policy, cases: new Map(), requests: new Map(), refusals: [], minute };
}

function acceptsFound(entry: Entry, event: Found): CaseState {
  return {
    id: event.item,
    found: event,
    place: event.counter,
    seal: null,
    transfer: null,
    collected: null,
    lastCount: null,
    evidence: [entry],
  };
}

function refuse(desk: Desk, entry: Entry, reason: string): void {
  const { event, origin } = entry;
  desk.refusals.push({ id: event.id, item: event.item, minute: event.minute, reason, origin });
}

export function phase(state: CustodyState, minute: number): 'unsealed' | 'held' | 'dispatched' | 'overdue' | 'collected' {
  if (state.collected) {
    return 'collected';
  }
  if (state.transfer) {
    return minute > state.transfer.until ? 'overdue' : 'dispatched';
  }
  return state.seal ? 'held' : 'unsealed';
}

function activeAbsence(state: CustodyState): boolean {
  return state.lastCount?.sight === 'absent';
}

function sealState<S extends CustodyState>(event: Sealed, state: S, desk: MatchUniverse<S>): string | undefined {
  if (state.place !== event.counter || state.transfer) {
    return 'seal must be registered at the holding counter';
  }
  if (state.seal) {
    return 'item already has an active seal';
  }
  const owner = desk.sealIndex
    ? desk.sealIndex.get(event.seal)
    : [...desk.cases.values()].find(other => other.seal === event.seal);
  if (owner) {
    return 'seal already belongs to another item';
  }
  state.seal = event.seal;
}

function dispatchState(event: Dispatch, state: CustodyState, policy: Policy): string | undefined {
  if (state.place !== event.from || state.transfer) {
    return 'dispatch differs from the current custody state';
  }
  if (state.seal !== event.seal) {
    return 'dispatch seal does not match the recorded seal';
  }
  if (activeAbsence(state)) {
    return 'last count reports the item absent';
  }
  if (event.until - event.minute > policy.transferMinutes) {
    return 'dispatch window exceeds the policy';
  }
  state.transfer = event;
  state.lastCount = null;
}

function receiveState(event: Receive, state: CustodyState): string | undefined {
  const dispatch = state.transfer;
  if (!dispatch || event.dispatch !== dispatch.id) {
    return 'receipt does not match the pending dispatch';
  }
  if (event.minute > dispatch.until) {
    return 'dispatch window has expired';
  }
  if (event.counter !== dispatch.to || event.seal !== dispatch.seal) {
    return 'receipt counter or seal differs from the dispatch';
  }
  state.place = event.counter;
  state.transfer = null;
}

function countState(event: Counted, state: CustodyState): string | undefined {
  if (state.place !== event.counter || event.seal !== state.seal || state.transfer) {
    return 'count is outside the item’s recorded custody';
  }
  state.lastCount = event;
}

function eligibleState(state: CustodyState): Candidate['hold'] {
  if (!state.seal) {
    return 'not-sealed';
  }
  if (state.transfer) {
    return 'in-transit';
  }
  return activeAbsence(state) ? 'absence' : 'none';
}

function examine(request: RequestSlip, state: CustodyState, minMarks: number): Candidate | undefined {
  if (state.collected || state.place !== request.counter || state.found.family !== request.family ||
      state.found.color !== request.color) {
    return undefined;
  }
  const matchingMarks = request.marks.filter(mark => state.found.marks.includes(mark)).length;
  const hold = eligibleState(state);
  return {
    item: state.id,
    counter: state.place,
    matchingMarks,
    qualifies: matchingMarks >= minMarks && hold === 'none',
    hold,
  };
}

export function reportMatch<S extends CustodyState>(desk: MatchUniverse<S>, request: RequestSlip, minute: number): MatchReport {
  const pool = desk.candidateStates ? [...desk.candidateStates(request)] : [...desk.cases.values()];
  const candidates = pool
    .map(state => examine(request, state, desk.policy.minimumMarks))
    .filter((candidate): candidate is Candidate => candidate !== undefined)
    .sort((a, b) => a.item < b.item ? -1 : a.item === b.item ? 0 : 1);
  const finalists = candidates.filter(item => item.qualifies);
  const enoughMarks = candidates.some(item => item.matchingMarks >= desk.policy.minimumMarks);
  let result: MatchReport['result'];
  if (minute - request.minute > desk.policy.requestMinutes) {
    result = 'expired';
  } else if (finalists.length > 1) {
    result = 'ambiguous';
  } else if (finalists.length === 1) {
    result = 'ready';
  } else {
    result = enoughMarks ? 'hold' : 'no-match';
  }
  const item = result === 'ready' ? finalists[0]!.item : null;
  const proof = fingerprint(Buffer.from(stable({
    request,
    candidates,
    item,
    policy: desk.policy,
    seal: item ? desk.cases.get(item)?.seal : null,
  })));
  return { request: request.id, minute, result, candidates, item, proof };
}

function collectState<S extends CustodyState>(event: Collect, state: S, desk: MatchUniverse<S>): string | undefined {
  const request = desk.requests.get(event.request);
  if (!request || event.minute <= request.minute || event.counter !== request.counter) {
    return 'claim request must precede pickup at the same counter';
  }
  const match = reportMatch(desk, request, event.minute);
  if (match.result !== 'ready' || match.item !== state.id || match.proof !== event.report) {
    return 'pickup report is stale or has no single eligible item';
  }
  if (event.seal !== state.seal) {
    return 'pickup seal does not match the item';
  }
  const count = state.lastCount;
  if (!count || count.sight !== 'seen' || event.minute - count.minute > desk.policy.countMinutes) {
    return 'pickup requires a current count of the sealed item';
  }
  state.collected = event;
}

export function applyCaseEvent<S extends CustodyState>(entry: { event: Event }, state: S, desk: MatchUniverse<S>): string | undefined {
  const event = entry.event;
  if (state.collected) {
    return 'item has already been collected';
  }
  switch (event.kind) {
    case 'sealed':
      return sealState(event, state, desk);
    case 'dispatch':
      return dispatchState(event, state, desk.policy);
    case 'receive':
      return receiveState(event, state);
    case 'count':
      return countState(event, state);
    case 'collect':
      return collectState(event, state, desk);
    default:
      return 'event does not update custody';
  }
}

export interface OrderedEntry {
  event: Event;
  /**
   * Origin is required by the in-memory replay path; the disk-backed reducer
   * may construct it lazily only when an event is refused.
   */
  origin?: Origin;
}

/**
 * Applies one already-ordered intake entry to a custody universe. The in-memory
 * replay and the disk-backed day reducer share this exact rule path so that
 * batch/resume review cannot diverge from a one-pass review.
 */
export function applyOrderedEntry<S extends CustodyState>(
  entry: OrderedEntry,
  desk: MatchUniverse<S>,
  createFound: (event: Found) => S,
  refuseEntry: (entry: OrderedEntry, reason: string) => void,
): void {
  const { event } = entry;
  if (event.kind === 'request') {
    desk.requests.set(event.id, event);
    return;
  }
  const state = desk.cases.get(event.item);
  if (event.kind === 'found') {
    if (state) {
      refuseEntry(entry, 'item already has a found record');
    } else {
      desk.cases.set(event.item, createFound(event));
    }
    return;
  }
  if (!state) {
    refuseEntry(entry, 'item has no earlier found record');
    return;
  }
  const error = applyCaseEvent(entry, state, desk);
  if (error) {
    refuseEntry(entry, error);
  }
}

export function replay(intake: Intake, policy: Policy, minute: number): Desk {
  const desk = emptyDesk(policy, minute);
  for (const entry of intake.entries) {
    const { event } = entry;
    if (event.minute > minute) {
      break;
    }
    if (event.kind === 'request') {
      desk.requests.set(event.id, event);
      continue;
    }
    const state = desk.cases.get(event.item);
    if (event.kind === 'found') {
      if (state) {
        refuse(desk, entry, 'item already has a found record');
      } else {
        desk.cases.set(event.item, acceptsFound(entry, event));
      }
      continue;
    }
    if (!state) {
      refuse(desk, entry, 'item has no earlier found record');
      continue;
    }
    const error = applyCaseEvent(entry, state, desk);
    if (error) {
      refuse(desk, entry, error);
    } else {
      state.evidence.push(entry);
    }
  }
  return desk;
}
