import { assemble, type Entry } from '../custody/intake.js';
import { policyOf } from '../custody/docket.js';
import { phase, replay, type Policy } from '../custody/case.js';
import { fingerprint, identifier, integer, requireWire, stable } from '../wire/bytes.js';
import { MAX_MINUTE } from '../wire/event.js';

interface Movement {
  dispatch: string;
  item: string;
  seal: string;
  from: string;
  to: string;
  departed: number;
  deadline: number;
  departedFrom: Entry['origin'];
  receipt: { id: string; minute: number; origin: Entry['origin'] } | null;
  refusalIds: string[];
  state: 'arrived' | 'traveling' | 'overdue';
}

function byNumberThenId(left: Movement, right: Movement): number {
  const order = left.departed - right.departed;
  if (order) {
    return order;
  }
  return left.dispatch < right.dispatch ? -1 : left.dispatch === right.dispatch ? 0 : 1;
}

export function movementLedger(
  inputs: readonly Buffer[],
  inputPolicy: Policy,
  counter: string,
  fromMinute: number,
  throughMinute: number,
) {
  identifier(counter, 'counter');
  integer(fromMinute, 'departure from minute', 1, MAX_MINUTE);
  integer(throughMinute, 'review through minute', fromMinute, MAX_MINUTE);
  const intake = assemble(inputs);
  const desk = replay(intake, policyOf(inputPolicy), throughMinute);
  const closed = new Map<string, Movement>();
  const pending: Movement[] = [];
  for (const item of desk.cases.values()) {
    for (const entry of item.evidence) {
      const event = entry.event;
      if (event.kind === 'receive') {
        const paired = closed.get(event.dispatch);
        if (paired) {
          paired.receipt = { id: event.id, minute: event.minute, origin: entry.origin };
          paired.state = 'arrived';
        }
      }
      if (event.kind !== 'dispatch' || event.minute < fromMinute || (event.from !== counter && event.to !== counter)) {
        continue;
      }
      const movement: Movement = {
        dispatch: event.id,
        item: item.id,
        seal: event.seal,
        from: event.from,
        to: event.to,
        departed: event.minute,
        deadline: event.until,
        departedFrom: entry.origin,
        receipt: null,
        refusalIds: [],
        state: throughMinute > event.until ? 'overdue' : 'traveling',
      };
      pending.push(movement);
      closed.set(event.id, movement);
    }
  }

  const refusalById = new Map(desk.refusals.map(refusal => [refusal.id, refusal]));
  for (const { event } of intake.entries) {
    if (event.kind === 'receive' && refusalById.has(event.id)) {
      closed.get(event.dispatch)?.refusalIds.push(event.id);
    }
  }

  const transfers = pending.sort(byNumberThenId);
  const totals = { arrived: 0, traveling: 0, overdue: 0, incoming: 0, outgoing: 0 };
  for (const row of transfers) {
    totals[row.state]++;
    totals[row.from === counter ? 'outgoing' : 'incoming']++;
  }
  const overdue = transfers
    .filter(row => row.state === 'overdue')
    .map(row => ({ dispatch: row.dispatch, item: row.item, lateBy: throughMinute - row.deadline }));
  const document = {
    counter,
    fromMinute,
    throughMinute,
    transfers,
    totals,
    overdue,
    packets: intake.packetDigests,
  };
  return { ...document, proof: fingerprint(Buffer.from(stable(document))) };
}

export function compareDiscovery(
  inputs: readonly Buffer[],
  policy: Policy,
  minute: number,
  itemId: string,
) {
  requireWire(inputs.length > 0, 'value', 'discovery review requires packet inputs');
  integer(minute, 'review minute', 1, MAX_MINUTE);
  identifier(itemId, 'item');
  const intake = assemble(inputs);
  const desk = replay(intake, policyOf(policy), minute);
  const item = desk.cases.get(itemId);
  requireWire(item, 'value', 'item has no accepted discovery');
  const observations = item.evidence.filter(({ event }) => event.kind === 'count').map(({ event, origin }) => {
    if (event.kind !== 'count') {
      throw new Error('evidence kind changed');
    }
    return { id: event.id, minute: event.minute, counter: event.counter, sight: event.sight, origin };
  });
  const reversals = [];
  for (let index = 1; index < observations.length; index++) {
    const previous = observations[index - 1]!;
    const current = observations[index]!;
    if (previous.counter !== current.counter) {
      continue;
    }
    if (previous.sight !== current.sight) {
      reversals.push({ counter: current.counter, from: previous.id, to: current.id, unseenMinutes: current.minute - previous.minute });
    }
  }
  return {
    item: itemId,
    foundAt: item.found.minute,
    foundCounter: item.found.counter,
    currentCounter: item.place,
    phase: phase(item, minute),
    observations,
    reversals,
    firstSource: item.evidence[0]!.origin,
  };
}
