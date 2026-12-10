/**
 * Acceptance sample for the batch/resumable day review.
 *
 * 1. Generates a genuine >= 64 MiB day of LFR1 originals (many booklets, one
 *    item's chain spread across foyer/gallery files, near-budget field sizes).
 * 2. Reviews it through the REAL batch pipeline in fresh processes: bounded
 *    `day ingest` chunks (each its own checkpoint/process) followed by one
 *    `day status` finalize over the durable SQLite checkpoint. Every child's
 *    peak resident set is measured (/proc VmHWM + resourceUsage) and the
 *    pipeline must stay within 128 MiB.
 * 3. Runs a second pipeline that stops after 24 batches (simulating a shift
 *    handover), resumes in bounded chunks, and requires the final proof to be
 *    identical to the uninterrupted reference pipeline.
 * 4. Seals and verifies a DAYC1 certificate offline against the checkpoint.
 *
 * Usage: node dist/examples/day-acceptance.js [targetMiB] [workDir]
 * Set KEEP_DAY=1 to retain the generated workspace after a successful run.
 */
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { DEFAULT_POLICY } from '../src/custody/docket.js';
import { generateDaySample } from './day-sample.js';

const MIB = 1024 * 1024;
const MEMORY_LIMIT_BYTES = 128 * MIB;
const PAUSE_BATCHES = 24;
const CHUNK_BATCHES = 64;
const RESUME_CHUNK_BATCHES = 32;

const here = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(here, '..', 'src', 'main.js');

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
  vmHwmBytes: number;
  durationMs: number;
}

function runCli(args: string[], label: string): Promise<CliResult> {
  return new Promise((resolvePromise, reject) => {
    const started = Date.now();
    const child = spawn(process.execPath, ['--expose-gc', CLI, ...args], {
      cwd: resolve(here, '..', '..'),
      env: {
        ...process.env,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --no-warnings`.trim(),
        // Batch stream churn is easier on glibc arenas with a capped arena count.
        MALLOC_ARENA_MAX: process.env.MALLOC_ARENA_MAX ?? '2',
        // Periodic reclamation keeps resident memory on the small live working set.
        DAY_GC_EVERY: process.env.DAY_GC_EVERY ?? '256',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let vmHwmKb = 0;
    child.stdout.on('data', chunk => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', chunk => {
      stderr += chunk.toString();
    });
    const sampler = setInterval(() => {
      if (child.pid) {
        readFile(`/proc/${child.pid}/status`, 'utf8').then(status => {
          const match = /^VmHWM:\s+(\d+)\s+kB/m.exec(status);
          if (match) {
            vmHwmKb = Math.max(vmHwmKb, Number(match[1]));
          }
        }).catch(() => undefined);
      }
    }, 10);
    child.on('error', error => {
      clearInterval(sampler);
      reject(error);
    });
    child.on('close', code => {
      clearInterval(sampler);
      resolvePromise({
        code,
        stdout,
        stderr,
        vmHwmBytes: vmHwmKb * 1024,
        durationMs: Date.now() - started,
      });
    });
    console.log(`  ▸ ${label} (pid ${child.pid})`);
  });
}

function parseJsonStdout(result: CliResult, label: string): Record<string, any> {
  assert.equal(result.code, 0, `${label} failed (exit ${result.code}):\n${result.stderr.slice(-2000)}`);
  try {
    return JSON.parse(result.stdout) as Record<string, any>;
  } catch (error) {
    throw new Error(`${label} emitted non-JSON stdout: ${error instanceof Error ? error.message : String(error)}\n${result.stdout.slice(0, 500)}`);
  }
}

function peakOf(result: CliResult, json?: Record<string, any>): number {
  return Math.max(result.vmHwmBytes, Number(json?.memory?.maxRssBytes ?? 0));
}

async function ingestUntilComplete(stateDir: string, dayDir: string, counter: string, minute: number, policyPath: string, label: string, batchSize: number): Promise<{ peakBytes: number; chunks: number }> {
  const init = await runCli([
    'day', 'init', stateDir,
    '--counter', counter, '--day', 'accept-20261210',
    '--minute', String(minute), '--policy', policyPath,
  ], `${label}: init`);
  parseJsonStdout(init, `${label} init`);
  const add = await runCli(['day', 'add', stateDir, dayDir], `${label}: add`);
  parseJsonStdout(add, `${label} add`);

  let peakBytes = init.vmHwmBytes;
  let chunks = 0;
  let pending = -1;
  while (pending !== 0) {
    const result = await runCli(
      ['day', 'ingest', stateDir, '--max-batches', String(batchSize)],
      `${label}: ingest chunk ${++chunks}`,
    );
    const progress = parseJsonStdout(result, `${label} ingest chunk ${chunks}`);
    peakBytes = Math.max(peakBytes, peakOf(result, progress));
    pending = Number(progress.sourcesPending);
    assert.ok(Number(progress.batchesCommitted) > 0 || pending === 0, `${label}: an ingest chunk must commit progress`);
  }
  return { peakBytes, chunks };
}

async function finalize(stateDir: string, label: string): Promise<{ summary: Record<string, any>; peakBytes: number }> {
  const result = await runCli(['day', 'status', stateDir], `${label}: finalize status`);
  const summary = parseJsonStdout(result, label);
  return { summary, peakBytes: peakOf(result, summary) };
}

async function main(): Promise<void> {
  const targetMiB = Number(process.argv[2] ?? 64);
  const explicitWork = process.argv[3];
  const workRoot = explicitWork ? resolve(explicitWork) : await mkdtemp(join(tmpdir(), 'counter-day-accept-'));
  await mkdir(workRoot, { recursive: true });
  const dayDir = join(workRoot, 'day');
  const policyPath = join(workRoot, 'policy.json');
  const referenceState = join(workRoot, 'state-reference');
  const resumeState = join(workRoot, 'state-resume');
  await writeFile(policyPath, JSON.stringify(DEFAULT_POLICY));

  console.log(`[1/5] Generating a ${targetMiB} MiB day sample in ${dayDir}`);
  // Field density is pinned to the memory acceptance composition: genuine
  // near-budget wire records with short counter codes.
  const sample = await generateDaySample({
    outDir: dayDir,
    targetBytes: targetMiB * MIB,
    markPadding: 32,
    idPadding: 16,
  });
  const reviewCounter = sample.reviewCounter;
  const sampleMiB = sample.bytes / MIB;
  console.log(`      ${sampleMiB.toFixed(2)} MiB | ${sample.packetCount} packets | ${sample.recordCount} records | ${sample.caseCount} items | counters ${sample.originCounter}→${reviewCounter} | reviewMinute=${sample.reviewMinute}`);
  assert.ok(sample.bytes >= 64 * MIB, `sample is only ${sample.bytes} bytes; requirement is >= 64 MiB`);

  console.log('[2/5] Reference batch pipeline: bounded ingest chunks + fresh finalize (memory gate)');
  const referenceIngest = await ingestUntilComplete(
    referenceState, dayDir, reviewCounter, sample.reviewMinute, policyPath, 'reference', CHUNK_BATCHES,
  );
  const referenceFinal = await finalize(referenceState, 'reference');
  const full = referenceFinal.summary;
  const peakBytes = Math.max(referenceIngest.peakBytes, referenceFinal.peakBytes);
  const peakMiB = peakBytes / MIB;
  console.log(`      reference pipeline peak RSS: ${peakMiB.toFixed(1)} MiB (${referenceIngest.chunks} ingest chunks + finalize); limit=128 MiB`);
  assert.ok(peakBytes <= MEMORY_LIMIT_BYTES, `reference pipeline peak RSS ${peakMiB.toFixed(1)} MiB exceeds 128 MiB`);
  assert.equal(full.caseCount, sample.caseCount, 'case count mismatch');
  assert.equal(full.settlement.signoffs, sample.caseCount, 'every generated case must be signed off');
  assert.equal(full.settlement.handovers.arrived, sample.caseCount, 'every handover must be settled');
  assert.equal(full.settlement.waitingCount, 0, 'clean sample must have no waiting items');
  assert.equal(full.settlement.blockedSourceCount, 0, 'clean sample must have no blocked sources');
  assert.deepEqual(full.issueCounts, {}, 'clean sample must produce no intake issues');
  assert.equal(full.refusedCount, 0, 'clean sample must produce no refusals');
  const fullProof = String(full.proof);

  console.log(`[3/5] Resume pipeline: stop after ${PAUSE_BATCHES} batches, continue in bounded chunks, compare proof`);
  await runCli(['day', 'init', resumeState, '--counter', reviewCounter, '--day', 'accept-20261210',
    '--minute', String(sample.reviewMinute), '--policy', policyPath], 'resume: init');
  await runCli(['day', 'add', resumeState, dayDir], 'resume: add');
  const pauseResult = await runCli(
    ['day', 'ingest', resumeState, '--max-batches', String(PAUSE_BATCHES)],
    'resume: ingest pause boundary',
  );
  const pause = parseJsonStdout(pauseResult, 'resume pause');
  assert.equal(pause.paused, true, 'ingest should report a paused batch boundary');
  assert.ok(Number(pause.batchesCommitted) === PAUSE_BATCHES, 'expected exactly the pause batch count');
  assert.ok(Number(pause.sourcesPending) > 0, 'some sources must remain pending at the pause');

  let resumePeak = pauseResult.vmHwmBytes;
  let pending = Number(pause.sourcesPending);
  let chunks = 0;
  while (pending > 0) {
    const chunkResult = await runCli(
      ['day', 'ingest', resumeState, '--max-batches', String(RESUME_CHUNK_BATCHES)],
      `resume: ingest chunk ${++chunks}`,
    );
    const progress = parseJsonStdout(chunkResult, `resume chunk ${chunks}`);
    resumePeak = Math.max(resumePeak, chunkResult.vmHwmBytes);
    pending = Number(progress.sourcesPending);
    assert.ok(Number(progress.batchesCommitted) > 0 || pending === 0, 'a resume chunk must commit progress');
  }
  const resumedFinal = await finalize(resumeState, 'resume');
  const resumed = resumedFinal.summary;
  resumePeak = Math.max(resumePeak, resumedFinal.peakBytes);
  const resumePeakMiB = resumePeak / MIB;
  console.log(`      resumed proof=${String(resumed.proof).slice(0, 16)}… reference proof=${fullProof.slice(0, 16)}…`);
  console.log(`      resume pipeline peak RSS=${resumePeakMiB.toFixed(1)} MiB (${chunks} continuation chunks + finalize); signoffs=${resumed.settlement.signoffs}; pending=${resumed.progress.sourcesPending}`);
  assert.equal(resumed.proof, fullProof, 'resumed batch pipeline must equal the uninterrupted result');
  assert.equal(resumed.settlement.signoffs, sample.caseCount);
  assert.equal(resumed.progress.sourcesPending, 0);
  assert.ok(resumePeak <= MEMORY_LIMIT_BYTES, `resume pipeline peak RSS ${resumePeakMiB.toFixed(1)} MiB exceeds 128 MiB`);

  console.log('[4/5] Seal and verify the day certificate offline');
  const certResult = await runCli(['day', 'cert', referenceState], 'day cert');
  const cert = parseJsonStdout(certResult, 'day cert');
  assert.ok(cert.proof, 'certificate proof missing');
  const verifyResult = await runCli(['day', 'verify-cert', join(referenceState, 'cert.json'), '--state', referenceState], 'day verify-cert');
  const verified = parseJsonStdout(verifyResult, 'day verify-cert');
  assert.equal(verified.verified, true, 'certificate verification failed');
  assert.equal(verified.matches, true, 'certificate replay mismatch');

  console.log('[5/5] Acceptance summary');
  const summary = {
    ok: true,
    sampleBytes: sample.bytes,
    sampleMiB: Number(sampleMiB.toFixed(2)),
    minimumMiB: 64,
    packetCount: sample.packetCount,
    recordCount: sample.recordCount,
    caseCount: sample.caseCount,
    peakRssBytes: peakBytes,
    peakRssMiB: Number(peakMiB.toFixed(2)),
    referenceIngestChunks: referenceIngest.chunks,
    resumePeakRssMiB: Number(resumePeakMiB.toFixed(2)),
    memoryLimitMiB: 128,
    withinMemoryLimit: peakBytes <= MEMORY_LIMIT_BYTES && resumePeak <= MEMORY_LIMIT_BYTES,
    resumeProofMatches: resumed.proof === fullProof,
    certificateVerified: verified.verified,
    workRoot,
  };
  console.log(JSON.stringify(summary, null, 2));

  if (process.env.KEEP_DAY !== '1' && explicitWork === undefined) {
    await rm(workRoot, { recursive: true, force: true });
  } else {
    console.log(`      retained workspace at ${workRoot}`);
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
