import assert from 'node:assert/strict';
import { DEFAULT_POLICY, inspectDesk, matchAt } from '../src/custody/docket.js';
import { holdingReview } from '../src/service/holds.js';
import { movementLedger } from '../src/service/ledger.js';
import { openWitness, sealWitness } from '../src/storage/witness.js';
import { inspectRegister } from '../src/wire/register.js';
import { beforePickup, dispatched, fullCase, packAt, request } from './fixtures.js';

const full = fullCase();
const damaged = packAt('foyer', 'damaged-copy', { ...dispatched, id: 'decoy-dispatch' });
damaged[damaged.length - 1]! ^= 1;
const marked = inspectRegister(damaged);
assert.deepEqual(marked.records.map(record => record.status), ['damaged']);
const before = holdingReview(beforePickup(), DEFAULT_POLICY, 32, 'gallery');
assert.equal(before.reviewed[0]?.pickup, 'ready');
const report = matchAt(beforePickup(), DEFAULT_POLICY, 32, request.id);
assert.equal(report.item, 'pouch');
const docket = inspectDesk([...full, damaged], DEFAULT_POLICY, 34);
assert.equal(docket.cases[0]?.phase, 'collected');
assert.equal(docket.intakeIssues[0]?.reason, 'record-damaged');
const movement = movementLedger(full, DEFAULT_POLICY, 'gallery', 1, 34);
assert.equal(movement.transfers[0]?.receipt?.minute, 30);
const witness = sealWitness([...full, damaged], { item: 'pouch', minute: 34, policy: DEFAULT_POLICY });
const opened = openWitness(witness);
assert.equal(opened.receipt.pickup, 'take-pouch');
assert.equal(opened.receipt.counter, 'gallery');
console.log(JSON.stringify({
  damage: docket.intakeIssues[0]?.reason,
  eligibleAtGallery: report.item,
  receiptAtMinute: movement.transfers[0]?.receipt?.minute,
  sealedPickup: opened.receipt.pickup,
  verified: opened.verified,
}));
