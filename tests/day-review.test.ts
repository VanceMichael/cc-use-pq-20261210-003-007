import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY, inspectDesk } from '../src/custody/docket.js';
import type { Issue } from '../src/custody/intake.js';
import { DayStore } from '../src/review/store.js';
import { buildDayReport } from '../src/review/reconcile.js';
import { certifyDay, proposeTentative, runDayReview, verifyCertificateFile } from '../src/review/engine.js';
import { expandInputPaths } from '../src/review/sources.js';
import { generateDaySample } from '../examples/day-sample.js';
import {
  beforePickup,
  counted,
  dispatched as dispatchedFixture,
  found as foundFixture,
  fullCase,
  fromFoyer,
  packAt,
} from '../examples/fixtures.js';
import { WireFault } from '../src/wire/bytes.js';

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, '..', 'src', 'main.js');
const POLICY = DEFAULT_POLICY;
const MIB = 1024 * 1024;

async function workDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `day-test-${prefix}-`));
}

async function writePolicy(root: string): Promise<void> {
  await writeFile(join(root, 'policy.json'), JSON.stringify(POLICY));
}

function policyPath(root: string): string {
  return join(root, 'policy.json');
}

async function writePackets(dayDir: string, entries: [string, Buffer][]): Promise<void> {
  await mkdir(dayDir, { recursive: true });
  await Promise.all(entries.map(([name, bytes]) => writeFile(join(dayDir, name), bytes)));
}

function cli(...args: string[]): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, NODE_OPTIONS: '--no-warnings' },
    timeout: 120000,
  });
}

function issueKey(issue: Issue): string {
  return JSON.stringify([
    issue.reason, issue.packetDigest, issue.packet ?? null, issue.counter ?? null,
    issue.ordinal ?? null, issue.at ?? null, issue.event ?? null, issue.item ?? null, issue.detail,
  ]);
}

const projection = (report: {
  cases: { item: string; phase: string; counter: string; seal: string | null; collectionEvent: string | null; receiving: unknown; lastCount: unknown }[];
}) =>
  report.cases.map(c => ({
    item: c.item, phase: c.phase, counter: c.counter, seal: c.seal,
    collectionEvent: c.collectionEvent, receiving: c.receiving, lastCount: c.lastCount,
  }));

test('batch day review is identical to the one-pass desk review including issues and refusals', async () => {
  const root = await workDir('parity');
  try {
    const dayDir = join(root, 'day');
    const stateDir = join(root, 'state');
    const full = fullCase();
    const damaged = packAt('foyer', 'damaged-copy', { ...dispatchedFixture, id: 'decoy-dispatch' });
    damaged[damaged.length - 1]! ^= 1;
    const lateAbsent = packAt('foyer', 'morning-inventory', {
      ...counted, id: 'morning-absent', minute: 15, counter: 'foyer', sight: 'absent' as const,
    });
    const buffers = [...full, damaged, lateAbsent];
    await writePackets(dayDir, [
      ['0-outbound.bin', full[0]!], ['1-received.bin', full[1]!], ['2-release.bin', full[2]!],
      ['3-damaged.bin', damaged], ['4-late-absent.bin', lateAbsent],
    ]);

    const report = await runDayReview(stateDir, { counter: 'gallery', day: 'parity', minute: 34, policy: POLICY }, [dayDir]);
    const oneShot = inspectDesk(buffers, POLICY, 34);

    assert.match(report.proof, /^[0-9a-f]{64}$/);
    assert.deepEqual(report.intakeIssues.map(issueKey).sort(), oneShot.intakeIssues.map(issueKey).sort());
    assert.equal(report.intakeIssues.length, oneShot.intakeIssues.length);
    assert.deepEqual(report.packetDigests, oneShot.packetDigests);
    assert.equal(report.exactRetries, oneShot.exactRetries);
    assert.equal(report.repeatedEvents, oneShot.repeatedEvents);
    assert.deepEqual(report.refused, oneShot.refused);
    assert.deepEqual(projection(report), projection(oneShot));
    assert.equal(report.signoffs.length, 0, 'the late absent count invalidates the pouch pickup basis');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('chunked ingest with reopened stores converges to the same proof as a single run', async () => {
  const root = await workDir('chunks');
  try {
    const dayDir = join(root, 'day');
    const sample = await generateDaySample({ outDir: dayDir, cases: 300, bucketSize: 40 });
    assert.equal(sample.caseCount, 300);
    const config = { counter: 'gallery', day: 'chunks', minute: sample.reviewMinute, policy: POLICY };

    // State A: one batch per store reopen, mimicking stop-and-continue.
    const stateA = join(root, 'state-a');
    let store = new DayStore(stateA);
    store.ensureConfig(config);
    const expanded = await expandInputPaths([dayDir], stateA);
    store.addSourcePaths(expanded);
    let progress = await store.ingest({ maxBatches: 1 });
    assert.equal(progress.batchesCommitted, 1);
    assert.equal(progress.paused, true);
    store.close();

    store = new DayStore(stateA);
    progress = await store.ingest({ maxBatches: 1 });
    assert.equal(progress.batchesCommitted, 1);
    store.close();

    store = new DayStore(stateA);
    progress = await store.ingest();
    assert.equal(progress.sourcesPending, 0);
    const reportA = buildDayReport(store, config);
    store.close();

    // State B: one uninterrupted run over the same originals.
    const reportB = await runDayReview(join(root, 'state-b'), config, [dayDir]);

    assert.equal(reportA.proof, reportB.proof, 'resumed chunked review must equal the one-pass batch result');
    assert.equal(reportA.signoffs.length, 300);
    assert.equal(reportA.waiting.length, 0);
    assert.equal(reportA.intakeIssues.length, 0);
    assert.equal(reportA.refused.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('SIGKILL during ingestion is recovered by resume with an identical final proof', async () => {
  const root = await workDir('kill');
  try {
    await writePolicy(root);
    const dayDir = join(root, 'day');
    const sample = await generateDaySample({ outDir: dayDir, cases: 1200, bucketSize: 60 });
    const stateK = join(root, 'state-killed');

    const init = cli('day', 'init', stateK, '--counter', 'gallery', '--day', 'kill',
      '--minute', String(sample.reviewMinute), '--policy', policyPath(root));
    assert.equal(init.status, 0, init.stderr);
    const add = cli('day', 'add', stateK, dayDir);
    assert.equal(add.status, 0, add.stderr);

    const killer = spawn(process.execPath, [CLI, 'day', 'ingest', stateK], {
      env: { ...process.env, NODE_OPTIONS: '--no-warnings' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    killer.stderr.on('data', chunk => { stderr += chunk.toString(); });
    killer.stdout.on('data', () => { /* drain the pipe */ });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolvePromise => {
      killer.on('close', (code, signal) => resolvePromise({ code, signal }));
    });
    await new Promise(resolvePromise => setTimeout(resolvePromise, 150));
    if (killer.exitCode === null) {
      killer.kill('SIGKILL');
    }
    const closeInfo = await closed;
    assert.ok(closeInfo.code === 0 || closeInfo.signal === 'SIGKILL', `unexpected child exit ${String(closeInfo.code)} ${String(closeInfo.signal)} ${stderr.slice(-300)}`);

    const resume = cli('day', 'resume', stateK);
    assert.equal(resume.status, 0, resume.stderr);
    const resumed = JSON.parse(resume.stdout) as Record<string, any>;
    assert.equal(resumed.progress.sourcesPending, 0);
    assert.equal(resumed.settlement.signoffs, sample.caseCount);
    assert.ok(Number(resumed.memory.maxRssBytes) <= 128 * MIB);

    const cleanState = join(root, 'state-clean');
    const clean = cli('day', 'run', cleanState, '--counter', 'gallery', '--day', 'kill',
      '--minute', String(sample.reviewMinute), '--policy', policyPath(root), dayDir);
    assert.equal(clean.status, 0, clean.stderr);
    const cleanReport = JSON.parse(clean.stdout) as Record<string, any>;
    assert.equal(resumed.proof, cleanReport.proof, 'killed-and-resumed proof must match a clean run');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('checkpoint status shows settled handovers, waiting records and time windows', async () => {
  const root = await workDir('status');
  try {
    await writePolicy(root);
    const dayDir = join(root, 'day');
    const pouch = fullCase();
    const overdue = packAt('foyer', 'wait-ship',
      { id: 'w-found', item: 'umbrella', kind: 'found', minute: 10, counter: 'foyer', family: 'umbrella', color: 'navy', marks: ['long handle', 'hook tip'] },
      { id: 'w-seal', item: 'umbrella', kind: 'sealed', minute: 12, counter: 'foyer', seal: 'seal-u' },
      { id: 'w-dispatch', item: 'umbrella', kind: 'dispatch', minute: 20, from: 'foyer', to: 'gallery', seal: 'seal-u', until: 36 });
    const coatOut = packAt('foyer', 'coat-out',
      { id: 'c-found', item: 'coat', kind: 'found', minute: 10, counter: 'foyer', family: 'coat', color: 'black', marks: ['wool', 'buttons'] },
      { id: 'c-seal', item: 'coat', kind: 'sealed', minute: 12, counter: 'foyer', seal: 'seal-c' },
      { id: 'c-dispatch', item: 'coat', kind: 'dispatch', minute: 20, from: 'foyer', to: 'gallery', seal: 'seal-c', until: 60 });
    const coatIn = packAt('gallery', 'coat-in',
      { id: 'c-arrive', item: 'coat', kind: 'receive', minute: 28, counter: 'gallery', dispatch: 'c-dispatch', seal: 'seal-c' });
    await writePackets(dayDir, [
      ['p0.bin', pouch[0]!], ['p1.bin', pouch[1]!], ['p2.bin', pouch[2]!],
      ['umbrella.bin', overdue], ['coat-out.bin', coatOut], ['coat-in.bin', coatIn],
    ]);

    const stateDir = join(root, 'state');
    const report = await runDayReview(stateDir, { counter: 'gallery', day: 'status', minute: 40, policy: POLICY }, [dayDir]);

    assert.equal(report.signoffs.length, 1);
    assert.equal(report.signoffs[0]?.collectionEvent, 'take-pouch');
    const pouchHandover = report.handovers.find(h => h.dispatch === 'ship-pouch');
    assert.equal(pouchHandover?.state, 'arrived');
    assert.equal(pouchHandover?.receipt?.minute, 30);
    const umbrella = report.waiting.find(w => w.item === 'umbrella');
    assert.equal(umbrella?.kind, 'receipt-overdue');
    assert.equal(umbrella?.window?.state, 'expired');
    assert.equal(umbrella?.window?.deadlineMinute, 36);
    const coat = report.waiting.find(w => w.item === 'coat');
    assert.equal(coat?.kind, 'count-needed');
    assert.equal(coat?.window?.type, 'count');
    assert.ok(report.windows.some(w => w.ref === 'w-dispatch' && w.state === 'expired'));
    assert.equal(report.handoverTotals.arrived, 2);
    assert.equal(report.handoverTotals.overdue, 1);
    assert.equal(report.handoverTotals.incoming, 3);
    const coatHandover = report.handovers.find(h => h.dispatch === 'c-dispatch');
    assert.equal(coatHandover?.state, 'arrived');
    assert.equal(coatHandover?.receipt?.minute, 28);

    const statusCli = cli('day', 'status', stateDir);
    assert.equal(statusCli.status, 0, statusCli.stderr);
    const summary = JSON.parse(statusCli.stdout) as Record<string, any>;
    assert.equal(summary.partial, false);
    assert.equal(summary.settlement.signoffs, 1);
    assert.ok(summary.memory.maxRssBytes > 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a truncated booklet is located and safely retried, including idempotent failed retries', async () => {
  const root = await workDir('retry');
  try {
    const dayDir = join(root, 'day');
    const stateDir = join(root, 'state');
    const good = packAt('foyer', 'retry-book',
      { id: 'r-found', item: 'book', kind: 'found', minute: 5, counter: 'foyer', family: 'book', color: 'red', marks: ['hardcover'] });
    await mkdir(dayDir, { recursive: true });
    await writeFile(join(dayDir, 'handover.bin'), good.subarray(0, good.length - 7));

    const config = { counter: 'foyer', day: 'retry', minute: 10, policy: POLICY };
    const store = new DayStore(stateDir);
    store.ensureConfig(config);
    const expanded = await expandInputPaths([dayDir], stateDir);
    store.addSourcePaths(expanded);
    await store.ingest();

    let report = buildDayReport(store, config);
    assert.equal(report.blockedSources.length, 1);
    const blocked = report.blockedSources[0]!;
    assert.ok(blocked.path.endsWith('handover.bin'));
    assert.ok(blocked.fault && blocked.fault.offset > 0);
    assert.ok(blocked.fault?.kind === 'truncated' || blocked.fault?.kind === 'integrity');
    assert.ok(report.intakeIssues.some(i => i.reason === 'invalid-packet' && (i.at ?? 0) > 0));
    const issueCountBefore = store.listIssueRows().filter(row => row.reason === 'invalid-packet').length;

    // Retrying the same still-truncated bytes is safe and does not duplicate
    // the diagnosis or records.
    store.requestRetry(null, true);
    await store.ingest();
    const issueCountAfterRetry = store.listIssueRows().filter(row => row.reason === 'invalid-packet').length;
    assert.equal(issueCountAfterRetry, issueCountBefore);

    // The complete re-send replaces the truncated file at the same path.
    await writeFile(join(dayDir, 'handover.bin'), good);
    await store.ingest();
    report = buildDayReport(store, config);
    assert.equal(report.blockedSources.length, 0);
    assert.ok(report.cases.some(c => c.item === 'book' && c.phase === 'unsealed'));
    store.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('exact re-sends are deduplicated while reused booklet numbers with new bytes conflict and can be quarantined', async () => {
  const root = await workDir('reuse');
  try {
    const dayDir = join(root, 'day');
    const stateDir = join(root, 'state');
    const a = fromFoyer();
    const conflict = packAt('foyer', 'outbound', { ...foundFixture, color: 'rose' });
    await writePackets(dayDir, [
      ['a.bin', a],
      ['a-copy.bin', Buffer.from(a)],
      ['conflict.bin', conflict],
    ]);

    const config = { counter: 'gallery', day: 'reuse', minute: 24, policy: POLICY };
    const report = await runDayReview(stateDir, config, [dayDir]);
    assert.equal(report.exactRetries, 1);
    assert.equal(report.packetDigests.length, 2);
    const reused = report.intakeIssues.filter(i => i.reason === 'packet-reused');
    assert.equal(reused.length, 2);
    assert.equal(new Set(reused.map(i => i.packetDigest)).size, 2);
    assert.ok(reused.every(i => i.packet === 'outbound' && i.counter === 'foyer'));
    assert.equal(report.cases.length, 0);

    // Quarantine the conflicting re-issue; the original booklet now reviews alone.
    const store = new DayStore(stateDir);
    const conflictPath = join(dayDir, 'conflict.bin');
    store.setEnabled(conflictPath, false);
    const repaired = buildDayReport(store, config);
    store.close();
    const oneShot = inspectDesk([a], POLICY, 24);
    assert.deepEqual(projection(repaired), projection(oneShot));
    assert.equal(repaired.cases[0]?.phase, 'dispatched');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a late first-half count invalidates a tentative sign-off and never remains a final签收', async () => {
  const root = await workDir('invalidate');
  try {
    await writePolicy(root);
    const dayDir = join(root, 'day');
    const stateDir = join(root, 'state');
    const early = beforePickup();
    await writePackets(dayDir, [['a-outbound.bin', early[0]!], ['b-received.bin', early[1]!]]);

    const config = { counter: 'gallery', day: 'late', minute: 33, policy: POLICY };
    const store = new DayStore(stateDir);
    store.ensureConfig(config);
    const expanded = await expandInputPaths([dayDir], stateDir);
    store.addSourcePaths(expanded);
    await store.ingest();
    const tentative = proposeTentative(store, config, 'pouch', 'claim-pouch', 33);
    assert.equal(tentative.match.result, 'ready');
    assert.equal(tentative.match.item, 'pouch');
    assert.equal(tentative.decision.status, 'tentative');
    const decisionId = tentative.decision.id;
    store.close();

    // At shift handover the missing first-half inventory arrives: an absent
    // count at minute 15, earlier than the dispatch at minute 20.
    const lateAbsent = packAt('foyer', 'morning-inventory', {
      ...counted, id: 'morning-absent', minute: 15, counter: 'foyer', sight: 'absent' as const,
    });
    await writeFile(join(dayDir, 'late-morning.bin'), lateAbsent);

    const store2 = new DayStore(stateDir);
    store2.addSourcePaths([join(dayDir, 'late-morning.bin')]);
    await store2.ingest();
    const after = buildDayReport(store2, config);
    const decision = after.decisions.find(d => d.id === decisionId);
    assert.ok(decision, 'the tentative decision must remain in the audit ledger');
    assert.equal(decision?.status, 'invalidated');
    assert.match(decision?.invalidationReason ?? '', /result-changed|basis-changed|absence|candidate/);
    assert.equal(after.signoffs.length, 0);
    const pouch = after.cases.find(c => c.item === 'pouch');
    assert.equal(pouch?.phase, 'held');
    assert.equal(pouch?.counter, 'foyer');
    assert.equal(pouch?.waiting?.kind, 'count-absent');

    // The recomputed day result equals a one-pass review of every original.
    const oneShot = inspectDesk([early[0]!, early[1]!, lateAbsent], POLICY, 33);
    assert.deepEqual(after.refused, oneShot.refused);
    assert.deepEqual(projection(after), projection(oneShot));
    store2.close();

    const decisionsCli = cli('day', 'decisions', stateDir);
    assert.equal(decisionsCli.status, 0, decisionsCli.stderr);
    const listed = JSON.parse(decisionsCli.stdout) as { decisions: { id: string; status: string }[] };
    assert.ok(listed.decisions.some(d => d.id === decisionId && d.status === 'invalidated'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('day certificates seal and verify replay; tampering is rejected', async () => {
  const root = await workDir('cert');
  try {
    const dayDir = join(root, 'day');
    const stateDir = join(root, 'state');
    const full = fullCase();
    await writePackets(dayDir, [
      ['0.bin', full[0]!], ['1.bin', full[1]!], ['2.bin', full[2]!],
    ]);
    const config = { counter: 'gallery', day: 'cert', minute: 34, policy: POLICY };
    await runDayReview(stateDir, config, [dayDir]);
    const sealed = await certifyDay(stateDir);
    assert.match(sealed.proof, /^[0-9a-f]{64}$/);
    const verified = await verifyCertificateFile(sealed.certificatePath, { stateDir });
    assert.equal(verified.verified, true);
    assert.equal(verified.matches, true);

    const sourcesVerify = await verifyCertificateFile(sealed.certificatePath, { sourcesDir: dayDir });
    assert.equal(sourcesVerify.matches, true);

    const { readFile } = await import('node:fs/promises');
    const certificate = JSON.parse(await readFile(sealed.certificatePath, 'utf8')) as { proof: string };
    certificate.proof = 'f'.repeat(64);
    const tampered = join(root, 'tampered.json');
    await writeFile(tampered, JSON.stringify(certificate));
    await assert.rejects(
      () => verifyCertificateFile(tampered),
      (error: unknown) => error instanceof WireFault && error.kind === 'integrity',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('CLI day run reports a bounded child peak RSS and the help lists the day workflow', async () => {
  const root = await workDir('cli');
  try {
    await writePolicy(root);
    const dayDir = join(root, 'day');
    const sample = await generateDaySample({ outDir: dayDir, cases: 60, bucketSize: 60 });
    const help = cli('--help');
    assert.equal(help.status, 0);
    assert.ok(JSON.parse(help.stdout).usage.some((line: string) => line.startsWith('day run ')));

    const stateDir = join(root, 'state');
    const run = cli('day', 'run', stateDir, '--counter', 'gallery', '--day', 'cli',
      '--minute', String(sample.reviewMinute), '--policy', policyPath(root), dayDir);
    assert.equal(run.status, 0, run.stderr);
    const summary = JSON.parse(run.stdout) as Record<string, any>;
    assert.equal(summary.caseCount, 60);
    assert.equal(summary.settlement.signoffs, 60);
    assert.ok(Number(summary.memory.maxRssBytes) <= 128 * MIB);

    const status = cli('day', 'status', stateDir);
    assert.equal(status.status, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).proof, summary.proof);

    const decisions = cli('day', 'decisions', stateDir);
    assert.equal(decisions.status, 0, decisions.stderr);
    assert.deepEqual(JSON.parse(decisions.stdout).decisions, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
