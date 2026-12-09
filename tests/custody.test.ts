import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_POLICY as policy, inspectDesk, matchAt, policyOf } from '../src/custody/docket.js';
import { assemble, MAX_PACKETS } from '../src/custody/intake.js';
import { holdingReview, compareCounts } from '../src/service/holds.js';
import { compareDiscovery, movementLedger } from '../src/service/ledger.js';
import { WireFault } from '../src/wire/bytes.js';
import { beforePickup, counted, dispatched, found, fromFoyer, fullCase, packAt, pickup, received, request, sealed, toGallery } from '../examples/fixtures.js';

test('a valid cross-counter handover, pickup and later replay use the same history', () => {
  const full = fullCase();
  const before = inspectDesk(full, policy, 19);
  assert.equal(before.cases[0]!.phase, 'held');
  assert.equal(before.cases[0]!.counter, 'foyer');
  const outbound = inspectDesk(full, policy, 26);
  assert.equal(outbound.cases[0]!.phase, 'dispatched');
  assert.equal(outbound.cases[0]!.receiving?.counter, 'gallery');
  assert.equal(outbound.inventory.foyer?.inTransit, 1);
  const arrived = inspectDesk(full, policy, 31);
  assert.equal(arrived.cases[0]!.phase, 'held');
  assert.equal(arrived.cases[0]!.counter, 'gallery');
  assert.equal(arrived.inventory.gallery?.held, 1);
  const released = inspectDesk(full, policy, 34);
  const state = released.cases[0]!;
  assert.equal(state.phase, 'collected');
  assert.equal(state.collectionEvent, 'take-pouch');
  assert.equal(released.inventory.gallery?.collected, 1);
  assert.deepEqual(state.history.map(x => x.kind), ['found', 'sealed', 'dispatch', 'receive', 'count', 'collect']);
  assert.deepEqual(state.history.map(x => x.origin.counter), ['foyer','foyer','foyer','gallery','gallery','gallery']);
  assert.equal(released.refused.length, 0);
  assert.deepEqual(inspectDesk([...full].reverse(), policy, 34), released);
});

test('transport replay deduplicates raw copies and stable record bytes independently', () => {
  const a = fromFoyer();
  const b = packAt('foyer', 'duplicate-event', found);
  const result = assemble([b, Buffer.from(a), a]);
  assert.equal(result.exactRetries, 1);
  assert.equal(result.repeatedEvents, 1);
  assert.equal(result.entries.length, 3);
  assert.equal(result.packetDigests.length, 2);
  assert.equal(result.issues.length, 0);
  assert.deepEqual(assemble([a, b, a]), result);
});

test('conflicting bytes under one packet name cannot admit either packet', () => {
  const a = fromFoyer();
  const b = packAt('foyer', 'outbound', { ...found, color: 'red' });
  const intake = assemble([a,b]);
  assert.equal(intake.entries.length, 0);
  assert.equal(intake.issues.length, 2);
  assert.deepEqual(intake.issues.map(issue => issue.reason), ['packet-reused', 'packet-reused']);
  assert.notEqual(intake.issues[0]!.packetDigest, intake.issues[1]!.packetDigest);
  assert.deepEqual(inspectDesk([a,b], policy, 24).cases, []);
});

test('event ID collisions quarantine different bytes even when records come from different packets', () => {
  const base = fromFoyer();
  const alternative = packAt('foyer', 'alternate', { ...found, color: 'rose' });
  const result = inspectDesk([base, alternative], policy, 32);
  assert.deepEqual(result.cases, []);
  assert.equal(result.intakeIssues.filter(row => row.reason === 'event-reused').length, 2);
  assert.deepEqual(result.refused.map(row => row.reason), ['item has no earlier found record', 'item has no earlier found record']);
});

test('events for one item at the same minute are excluded without affecting a different object', () => {
  const other = { ...found, item: 'umbrella', id: 'found-umbrella', minute: 12 };
  const raw = packAt('foyer', 'close-time', found, sealed, { ...sealed, id: 'alternate-seal' }, other);
  const result = inspectDesk([raw], policy, 15);
  assert.deepEqual(result.cases.map(x => [x.item,x.phase]), [['pouch','unsealed'],['umbrella','unsealed']]);
  assert.equal(result.intakeIssues.length, 2);
  assert.ok(result.intakeIssues.every(row => row.reason === 'time-conflict' && row.item === 'pouch'));
  assert.equal(result.inventory.foyer?.unsealed, 2);
});

test('a receiver claiming the source desk’s packet number cannot acquire custody', () => {
  const falsePacket = packAt('foyer', 'wrong-issuer', received);
  const result = inspectDesk([fromFoyer(), falsePacket], policy, 32);
  assert.equal(result.cases[0]!.phase, 'dispatched');
  assert.equal(result.cases[0]!.counter, 'foyer');
  assert.equal(result.refused.length, 0);
  assert.equal(result.intakeIssues[0]!.reason, 'wrong-counter');
  assert.equal(result.intakeIssues[0]!.event, received.id);
});

test('late receipt is refused while an on-limit receipt is accepted', () => {
  const late = packAt('gallery', 'late', { ...received, minute: 37 });
  const overdue = inspectDesk([fromFoyer(), late], policy, 40);
  assert.equal(overdue.cases[0]!.phase, 'overdue');
  assert.equal(overdue.inventory.foyer?.overdue, 1);
  assert.equal(overdue.refused[0]!.reason, 'dispatch window has expired');
  const onTime = packAt('gallery', 'on-time', { ...received, minute: 36 });
  const admitted = inspectDesk([fromFoyer(), onTime], policy, 40);
  assert.equal(admitted.cases[0]!.phase, 'held');
  assert.equal(admitted.cases[0]!.counter, 'gallery');
  assert.deepEqual(admitted.refused, []);
});

test('simultaneous claims expose ambiguity and do not permit collection', () => {
  const extraFound = { ...found, counter: 'gallery', item: 'duplicate', id: 'found-copy', minute: 21 };
  const extraSeal = { ...sealed, counter: 'gallery', item: 'duplicate', id: 'seal-copy', seal: 'seal-g', minute: 22 };
  const inputs = [...beforePickup(), packAt('gallery', 'second-item', extraFound, extraSeal)];
  const report = matchAt(inputs, policy, 33, request.id);
  assert.equal(report.result, 'ambiguous');
  assert.equal(report.item, null);
  assert.deepEqual(report.candidates.map(x => x.item), ['duplicate','pouch']);
  const issuedEarlier = packAt('gallery', 'previous-release', pickup());
  const final = inspectDesk([...inputs, issuedEarlier], policy, 34);
  assert.equal(final.refused[0]!.reason, 'pickup report is stale or has no single eligible item');
  assert.equal(final.inventory.gallery?.held, 2);
  assert.equal(holdingReview(inputs, policy, 33, 'gallery').reviewed[1]!.pickup, 'ambiguous');
});

test('unseen or stale stock is distinct from a stale claim', () => {
  const local = packAt('foyer', 'earlier', found, sealed);
  const early = packAt('foyer', 'short-claim', { ...request, counter: 'foyer', minute: 25 });
  const noCount = holdingReview([local,early], policy, 26, 'foyer');
  assert.equal(noCount.reviewed[0]!.pickup, 'no-count');
  const missing = packAt('foyer', 'missed', { ...counted, counter: 'foyer', minute: 27, sight: 'absent' });
  const onHold = holdingReview([local,early,missing], policy, 27, 'foyer');
  assert.equal(onHold.reviewed[0]!.pickup, 'absent');
  assert.equal(matchAt([local,early,missing], policy, 27, request.id).result, 'hold');
  assert.equal(matchAt([local,early], policy, 116, request.id).result, 'expired');
});

test('an expired stock count prevents pickup without rewriting the seen observation', () => {
  const inputs = beforePickup();
  const late = packAt('gallery', 'late-release', pickup(inputs, 47));
  const state = inspectDesk([...inputs, late], policy, 48);
  assert.equal(state.cases[0]!.phase, 'held');
  assert.equal(state.cases[0]!.lastCount?.minute, 31);
  assert.equal(state.refused[0]!.reason, 'pickup requires a current count of the sealed item');
  const timely = packAt('gallery', 'edge-release', pickup(inputs,46));
  assert.equal(inspectDesk([...inputs,timely], policy, 48).cases[0]!.phase, 'collected');
});

test('a duplicate pickup under a new event number does not close the case twice', () => {
  const bytes = [...fullCase(), packAt('gallery','repeat-action',{ ...pickup(), id: 'second-take', minute: 34 })];
  const result = inspectDesk(bytes, policy, 34);
  assert.equal(result.cases[0]!.collectionEvent, 'take-pouch');
  assert.equal(result.inventory.gallery?.collected, 1);
  assert.deepEqual(result.refused.map(row => [row.id,row.reason]), [['second-take','item has already been collected']]);
});

test('movement review keeps the attempted late arrival separate from the accepted receipt', () => {
  const late = packAt('gallery', 'late', { ...received, minute: 37 });
  const result = movementLedger([fromFoyer(),late], policy, 'gallery', 1, 42);
  assert.deepEqual(result.totals, { arrived: 0, traveling: 0, overdue: 1, incoming: 1, outgoing: 0 });
  assert.equal(result.transfers[0]!.receipt, null);
  assert.equal(result.transfers[0]!.departedFrom.packet, 'outbound');
  assert.deepEqual(result.transfers[0]!.refusalIds, [received.id]);
  assert.deepEqual(result.overdue, [{ item: 'pouch', dispatch: 'ship-pouch', lateBy: 6 }]);
  assert.equal(movementLedger([fromFoyer(),toGallery()], policy, 'gallery', 21, 42).transfers.length, 0);
});

test('count comparison and discovery retain the relevant evidence at time boundaries', () => {
  const seen = packAt('foyer', 'observed', { ...counted, id: 'seen', counter: 'foyer', minute: 13 });
  const absent = packAt('foyer', 'missing', { ...counted, id: 'missing', counter: 'foyer', sight: 'absent', minute: 14 });
  const bytes = [fromFoyer(), seen, absent];
  const discovery = compareDiscovery(bytes, policy, 25, 'pouch');
  assert.deepEqual(discovery.reversals, [{ counter: 'foyer', from: 'seen', to: 'missing', unseenMinutes: 1 }]);
  assert.equal(discovery.firstSource.packet, 'outbound');
  const change = compareCounts(bytes, policy, 13, 25, 'foyer');
  assert.equal(change.changes[0]?.before?.count, 'seen');
  assert.equal(change.changes[0]?.after?.count, 'absent');
  assert.equal(change.refusals[0]?.reason, 'last count reports the item absent');
  assert.throws(() => compareCounts(bytes, policy, 25, 13, 'foyer'), WireFault);
});

test('full input budget and policy values fail closed', () => {
  assert.throws(() => assemble([]), WireFault);
  assert.throws(() => assemble(Array(MAX_PACKETS + 1).fill(fromFoyer())), WireFault);
  assert.throws(() => assemble([Buffer.alloc(2 * 1024 * 1024 + 1)]), WireFault);
  assert.throws(() => policyOf({ ...policy, unrelated: 1 }), WireFault);
  assert.throws(() => policyOf({ ...policy, countMinutes: -1 }), WireFault);
  assert.throws(() => matchAt([fromFoyer()], policy, 33, request.id), WireFault);
});
