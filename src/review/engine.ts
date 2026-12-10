import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WireFault } from '../wire/bytes.js';
import { writeJsonAtomic } from './persist.js';
import { expandInputPaths } from './sources.js';
import { DayStore } from './store.js';
import { buildCompactSummary, buildDayReport, evaluateRequestAt } from './reconcile.js';
import { canonicalFingerprint } from './canonical.js';
import type { DayCertificate, DayConfig, DayReport, DecisionView } from './types.js';

export function openStore(stateDir: string): DayStore {
  return new DayStore(stateDir);
}

export async function ingestPaths(
  stateDir: string,
  config: DayConfig,
  paths: readonly string[],
  options: { maxBatches?: number; retryFailed?: boolean } = {},
): Promise<{ store: DayStore; expanded: string[]; progress: Awaited<ReturnType<DayStore['ingest']>> }> {
  const store = openStore(stateDir);
  try {
    store.ensureConfig(config);
    const expanded = await expandInputPaths(paths, stateDir);
    store.addSourcePaths(expanded);
    const progress = await store.ingest(options);
    return { store, expanded, progress };
  } catch (error) {
    store.close();
    throw error;
  }
}

/** One-command batch review used by the acceptance harness and operators. */
export async function runDayReview(stateDir: string, config: DayConfig, paths: readonly string[]): Promise<DayReport> {
  const store = openStore(stateDir);
  try {
    store.ensureConfig(config);
    const expanded = await expandInputPaths(paths, stateDir);
    store.addSourcePaths(expanded);
    await store.ingest();
    const report = buildDayReport(store, config, { withMemory: true });
    await writeJsonAtomic(join(stateDir, 'report.json'), report);
    return report;
  } finally {
    store.close();
  }
}

export interface TentativeResult {
  decision: DecisionView;
  match: ReturnType<typeof evaluateRequestAt>;
}

/**
 * Records a provisional sign-off conclusion bound to the current input
 * generation. The conclusion is never promoted to a final签收: later
 * finalizations recompute the basis and invalidate it when late inventory or
 * handover records change the claim.
 */
export function proposeTentative(store: DayStore, config: DayConfig, item: string, requestId: string, minute?: number): TentativeResult {
  const atMinute = minute ?? config.minute;
  const summary = buildCompactSummary(store, config);
  const match = evaluateRequestAt(store, config, requestId, atMinute);
  if (!match.candidates.some(candidate => candidate.item === item)) {
    throw new WireFault('value', `request ${requestId} has no candidate for item ${item} at minute ${atMinute}`, 0);
  }
  const id = `tent-${item}-${requestId}-${atMinute}-${canonicalFingerprint(match.proof).slice(0, 12)}`;
  const now = new Date().toISOString();
  store.putDecision({
    id,
    item,
    request: requestId,
    minute: atMinute,
    generation: summary.generation,
    basisProof: match.proof,
    snapshotJson: JSON.stringify(match),
    status: 'tentative',
    detail: `provisional conclusion at minute ${atMinute}; recomputed on every finalization`,
  });
  const decisions = store.listDecisionRows();
  const row = decisions.find(candidate => candidate.id === id);
  if (!row) {
    throw new Error('decision was not persisted');
  }
  const decision: DecisionView = {
    id: row.id,
    kind: 'tentative-signoff',
    item: row.item,
    request: row.request,
    minute: row.minute,
    generation: row.generation,
    basisProof: row.basis_proof,
    currentProof: row.current_proof,
    status: row.status as DecisionView['status'],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    invalidationReason: row.invalidation_reason,
    detail: row.detail,
  };
  return { decision, match };
}

export async function certifyDay(stateDir: string): Promise<{ certificatePath: string; proof: string; reportProof: string }> {
  const store = openStore(stateDir);
  try {
    const config = store.getConfig();
    requireConfig(config);
    const summary = buildCompactSummary(store, config);
    await writeJsonAtomic(join(stateDir, 'report.json'), summary);
    const certificate: DayCertificate = { format: 'DAYC1', report: summary, proof: '' };
    certificate.proof = canonicalFingerprint({ format: certificate.format, report: summary });
    const certificatePath = join(stateDir, 'cert.json');
    await writeJsonAtomic(certificatePath, certificate);
    return { certificatePath, proof: certificate.proof, reportProof: summary.proof };
  } finally {
    store.close();
  }
}

export interface VerificationResult {
  verified: boolean;
  certificateProof: string;
  recomputedProof: string;
  matches: boolean;
  source: 'state' | 'sources';
}

interface CertificateReport {
  counter: string;
  day: string;
  minute: number;
  policy: DayConfig['policy'];
  proof: string;
}

export async function verifyCertificateFile(
  certificatePath: string,
  options: { stateDir?: string; sourcesDir?: string } = {},
): Promise<VerificationResult> {
  const raw = await readFile(certificatePath, 'utf8');
  const certificate = JSON.parse(raw) as DayCertificate;
  requireWireCertificate(certificate);
  const certificateProof = canonicalFingerprint({ format: 'DAYC1', report: certificate.report });
  if (certificateProof !== certificate.proof) {
    throw new WireFault('integrity', 'day certificate proof does not match its report', 0);
  }
  const report = certificate.report as CertificateReport;
  const config: DayConfig = {
    counter: report.counter,
    day: report.day,
    minute: report.minute,
    policy: report.policy,
  };

  if (options.stateDir) {
    const store = openStore(options.stateDir);
    try {
      const current = store.getConfig();
      if (current && JSON.stringify(current) !== JSON.stringify(config)) {
        throw new WireFault('schema', 'state configuration differs from the certificate', 0);
      }
      const summary = buildCompactSummary(store, config);
      return finishVerification(certificate, summary.proof, 'state', report.proof);
    } finally {
      store.close();
    }
  }

  if (options.sourcesDir) {
    const temporary = await mkdtemp(join(tmpdir(), 'counter-day-verify-'));
    const store = openStore(temporary);
    try {
      store.ensureConfig(config);
      const expanded = await expandInputPaths([options.sourcesDir], temporary);
      store.addSourcePaths(expanded);
      await store.ingest();
      const summary = buildCompactSummary(store, config);
      return finishVerification(certificate, summary.proof, 'sources', report.proof);
    } finally {
      store.close();
      await rm(temporary, { recursive: true, force: true });
    }
  }

  // Without originals there is nothing to replay; the envelope itself is valid.
  return {
    verified: true,
    certificateProof,
    recomputedProof: report.proof,
    matches: true,
    source: 'state',
  };
}

function finishVerification(
  certificate: DayCertificate,
  recomputedProof: string,
  source: VerificationResult['source'],
  claimedProof: string,
): VerificationResult {
  const matches = recomputedProof === claimedProof;
  if (!matches) {
    throw new WireFault('integrity', 'recomputed day review differs from the certificate', 0);
  }
  return { verified: true, certificateProof: certificate.proof, recomputedProof, matches, source };
}

function requireConfig(config: DayConfig | null): asserts config is DayConfig {
  if (!config) {
    throw new WireFault('schema', 'state directory has no day configuration; run `day init` or `day run` first', 0);
  }
}

function requireWireCertificate(certificate: DayCertificate): asserts certificate is DayCertificate {
  if (!certificate || certificate.format !== 'DAYC1' || !certificate.report || typeof certificate.proof !== 'string') {
    throw new WireFault('schema', 'not a DAYC1 day certificate', 0);
  }
}

const SUMMARY_WAITING_LIMIT = 200;

export function summarizeReport(report: DayReport, reportPath?: string): Record<string, unknown> {
  const issueCounts: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const issue of report.intakeIssues) {
    issueCounts[issue.reason] = (issueCounts[issue.reason] ?? 0) + 1;
  }
  const decisionCounts: Record<string, number> = { tentative: 0, confirmed: 0, invalidated: 0 };
  for (const decision of report.decisions) {
    decisionCounts[decision.status] = (decisionCounts[decision.status] ?? 0) + 1;
  }
  const inventoryTotals = { held: 0, unsealed: 0, inTransit: 0, overdue: 0, absent: 0, collected: 0 };
  for (const row of Object.values(report.inventory)) {
    inventoryTotals.held += row.held;
    inventoryTotals.unsealed += row.unsealed;
    inventoryTotals.inTransit += row.inTransit;
    inventoryTotals.overdue += row.overdue;
    inventoryTotals.absent += row.absent;
    inventoryTotals.collected += row.collected;
  }
  const waiting = report.waiting.length <= SUMMARY_WAITING_LIMIT
    ? report.waiting
    : [...report.waiting.slice(0, SUMMARY_WAITING_LIMIT)];
  return {
    format: report.format,
    counter: report.counter,
    day: report.day,
    minute: report.minute,
    partial: report.partial,
    generation: report.generation,
    proof: report.proof,
    progress: report.progress,
    packetCount: report.packetDigests.length,
    exactRetries: report.exactRetries,
    repeatedEvents: report.repeatedEvents,
    issueCounts,
    refusedCount: report.refused.length,
    caseCount: report.cases.length,
    inventoryTotals,
    settlement: {
      signoffs: report.signoffs.length,
      handovers: report.handoverTotals,
      handoverRows: report.handovers.filter(row => row.state !== 'arrived'),
      waitingCount: report.waiting.length,
      waiting,
      waitingTruncated: report.waiting.length > SUMMARY_WAITING_LIMIT,
      windowCount: report.windows.length,
      blockedSourceCount: report.blockedSources.length,
      blockedSources: report.blockedSources,
      decisions: decisionCounts,
    },
    decisions: report.decisions,
    ...(report.memory ? { memory: report.memory } : {}),
    ...(reportPath ? { reportPath } : {}),
  };
}
