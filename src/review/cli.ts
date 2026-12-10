import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { jsonInput, writeOutput } from '../storage/files.js';
import { policyOf, DEFAULT_POLICY } from '../custody/docket.js';
import { integer, identifier, requireWire, WireFault } from '../wire/bytes.js';
import { MAX_MINUTE } from '../wire/event.js';
import {
  certifyDay,
  openStore,
  proposeTentative,
  verifyCertificateFile,
} from './engine.js';
import { buildCompactSummary, buildDayReport } from './reconcile.js';
import { writeJsonAtomic } from './persist.js';
import { expandInputPaths } from './sources.js';
import type { DayConfig, DecisionView } from './types.js';

interface ParsedArgs {
  positional: string[];
  flags: Map<string, string | boolean>;
}

function parseArgs(args: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let index = 0; index < args.length; index++) {
    const token = args[index]!;
    if (token.startsWith('--')) {
      const name = token.slice(2);
      const next = args[index + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags.set(name, next);
        index++;
      } else {
        flags.set(name, true);
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

function flagString(parsed: ParsedArgs, name: string, label = name): string {
  const value = parsed.flags.get(name);
  requireWire(typeof value === 'string' && value.length > 0, 'schema', `--${name} ${label} is required`);
  return value;
}

function flagNumber(parsed: ParsedArgs, name: string, low: number, high: number): number | undefined {
  const value = parsed.flags.get(name);
  if (typeof value !== 'string') {
    return undefined;
  }
  requireWire(/^[1-9][0-9]{0,9}$/.test(value), 'value', `invalid --${name}`);
  return integer(Number(value), name, low, high);
}

async function configFromFlags(parsed: ParsedArgs): Promise<DayConfig> {
  const counter = identifier(flagString(parsed, 'counter'), 'counter');
  const day = flagString(parsed, 'day', 'day label');
  const minute = flagNumber(parsed, 'minute', 1, MAX_MINUTE);
  requireWire(minute !== undefined, 'schema', '--minute is required');
  const policyPath = parsed.flags.get('policy');
  const policy = typeof policyPath === 'string' ? policyOf(await jsonInput(policyPath, 4096)) : DEFAULT_POLICY;
  return { counter, day, minute, policy };
}

function stateDirOf(positional: string[], index = 0): string {
  const raw = positional[index];
  requireWire(raw && raw.length > 0, 'schema', 'state directory is required');
  return resolve(raw);
}

/** Reclaims ingestion churn before the whole-day finalize in the same process. */
function forceGc(): void {
  (globalThis as unknown as { gc?: () => void }).gc?.();
}

async function existingConfig(stateDir: string): Promise<DayConfig> {
  const store = openStore(stateDir);
  try {
    const config = store.getConfig();
    requireWire(config, 'schema', 'state has no day configuration; run `day init` or `day run` first');
    return config;
  } finally {
    store.close();
  }
}

export async function executeDay(args: string[]): Promise<unknown> {
  const [subcommand, ...rest] = args;
  const parsed = parseArgs(rest);
  switch (subcommand) {
    case 'init':
      return dayInit(parsed);
    case 'add':
      return dayAdd(parsed);
    case 'ingest':
      return dayIngest(parsed, false);
    case 'resume':
      return dayResume(parsed);
    case 'status':
      return dayStatus(parsed, false);
    case 'report':
      return dayStatus(parsed, true);
    case 'run':
      return dayRun(parsed);
    case 'retry':
      return dayRetry(parsed);
    case 'quarantine':
      return daySetEnabled(parsed, false);
    case 'include':
      return daySetEnabled(parsed, true);
    case 'propose':
      return dayPropose(parsed);
    case 'decisions':
      return dayDecisions(parsed);
    case 'issues':
      return dayIssues(parsed);
    case 'cert':
      return dayCert(parsed);
    case 'verify-cert':
      return dayVerifyCert(parsed);
    default:
      throw new WireFault('schema', `unknown day subcommand: ${String(subcommand)}`, 0);
  }
}

async function dayInit(parsed: ParsedArgs): Promise<{ state: string; config: DayConfig }> {
  const stateDir = stateDirOf(parsed.positional, 0);
  mkdirSync(stateDir, { recursive: true });
  const config = await configFromFlags(parsed);
  const store = openStore(stateDir);
  try {
    store.ensureConfig(config);
  } finally {
    store.close();
  }
  return { state: stateDir, config };
}

async function dayAdd(parsed: ParsedArgs): Promise<{ state: string; added: number; sources: string[] }> {
  const stateDir = stateDirOf(parsed.positional, 0);
  mkdirSync(stateDir, { recursive: true });
  const paths = parsed.positional.slice(1);
  requireWire(paths.length >= 1, 'schema', 'at least one packet path or directory is required');
  const expanded = await expandInputPaths(paths, stateDir);
  const store = openStore(stateDir);
  try {
    store.addSourcePaths(expanded);
    return { state: stateDir, added: expanded.length, sources: store.listSources().map(source => source.path) };
  } finally {
    store.close();
  }
}

async function dayIngest(parsed: ParsedArgs, _resume: boolean): Promise<unknown> {
  const stateDir = stateDirOf(parsed.positional, 0);
  mkdirSync(stateDir, { recursive: true });
  const maxBatches = flagNumber(parsed, 'max-batches', 1, 100000);
  const retryFailed = parsed.flags.get('retry-failed') === true;
  const store = openStore(stateDir);
  try {
    const progress = await store.ingest(
      maxBatches === undefined ? { retryFailed } : { maxBatches, retryFailed },
    );
    return { state: stateDir, ...progress };
  } finally {
    store.close();
  }
}

async function dayResume(parsed: ParsedArgs): Promise<unknown> {
  const stateDir = stateDirOf(parsed.positional, 0);
  mkdirSync(stateDir, { recursive: true });
  const config = await existingConfig(stateDir);
  const full = parsed.flags.get('full') === true;
  const reportPath = `${stateDir}/report.json`;
  const store = openStore(stateDir);
  try {
    await store.ingest();
    forceGc();
    if (full) {
      const report = buildDayReport(store, config, { withMemory: true });
      await writeJsonAtomic(reportPath, report);
      return report;
    }
    const summary = buildCompactSummary(store, config, { withMemory: true });
    await writeJsonAtomic(reportPath, summary);
    return { ...summary, reportPath };
  } finally {
    store.close();
  }
}

async function dayStatus(parsed: ParsedArgs, writeReport: boolean): Promise<unknown> {
  const stateDir = stateDirOf(parsed.positional, 0);
  const config = await existingConfig(stateDir);
  const full = parsed.flags.get('full') === true;
  const reportPath = `${stateDir}/report.json`;
  const store = openStore(stateDir);
  try {
    if (full) {
      const report = buildDayReport(store, config, { withMemory: true });
      if (writeReport) {
        await writeJsonAtomic(reportPath, report);
      }
      return report;
    }
    const summary = buildCompactSummary(store, config, { withMemory: true });
    if (writeReport) {
      await writeJsonAtomic(reportPath, summary);
      return { ...summary, reportPath };
    }
    return summary;
  } finally {
    store.close();
  }
}

async function dayRun(parsed: ParsedArgs): Promise<unknown> {
  const stateDir = stateDirOf(parsed.positional, 0);
  mkdirSync(stateDir, { recursive: true });
  const config = await configFromFlags(parsed);
  const paths = parsed.positional.slice(1);
  requireWire(paths.length >= 1, 'schema', 'at least one day packet path or directory is required');
  const full = parsed.flags.get('full') === true;
  const reportPath = `${stateDir}/report.json`;
  const store = openStore(stateDir);
  try {
    store.ensureConfig(config);
    const expanded = await expandInputPaths(paths, stateDir);
    store.addSourcePaths(expanded);
    await store.ingest();
    forceGc();
    if (full) {
      const report = buildDayReport(store, config, { withMemory: true });
      await writeJsonAtomic(reportPath, report);
      return report;
    }
    const summary = buildCompactSummary(store, config, { withMemory: true });
    await writeJsonAtomic(reportPath, summary);
    return { ...summary, reportPath };
  } finally {
    store.close();
  }
}

async function dayRetry(parsed: ParsedArgs): Promise<{ state: string; requested: number; progress: unknown }> {
  const stateDir = stateDirOf(parsed.positional, 0);
  mkdirSync(stateDir, { recursive: true });
  const pathFlags = parsed.flags.get('path');
  const paths = typeof pathFlags === 'string' ? [resolve(pathFlags)] : [];
  const allFailed = parsed.flags.get('all-failed') === true;
  requireWire(paths.length > 0 || allFailed, 'schema', 'provide --path or --all-failed');
  const store = openStore(stateDir);
  try {
    const requested = store.requestRetry(paths.length > 0 ? paths : null, allFailed);
    const progress = await store.ingest();
    return { state: stateDir, requested, progress };
  } finally {
    store.close();
  }
}

async function daySetEnabled(parsed: ParsedArgs, enabled: boolean): Promise<{ state: string; path: string; enabled: boolean }> {
  const stateDir = stateDirOf(parsed.positional, 0);
  const path = parsed.positional[1];
  requireWire(path, 'schema', 'source path is required');
  const resolved = resolve(path);
  const store = openStore(stateDir);
  try {
    const source = store.setEnabled(resolved, enabled);
    return { state: stateDir, path: source.path, enabled: source.enabled };
  } finally {
    store.close();
  }
}

async function dayPropose(parsed: ParsedArgs): Promise<unknown> {
  const stateDir = stateDirOf(parsed.positional, 0);
  const item = identifier(parsed.positional[1], 'item');
  const request = identifier(parsed.positional[2], 'request id');
  const config = await existingConfig(stateDir);
  const minuteFlag = flagNumber(parsed, 'minute', 1, MAX_MINUTE);
  const store = openStore(stateDir);
  try {
    const result = proposeTentative(store, config, item, request, minuteFlag ?? undefined);
    return {
      decision: result.decision,
      match: {
        request: result.match.request,
        minute: result.match.minute,
        result: result.match.result,
        item: result.match.item,
        proof: result.match.proof,
        candidates: result.match.candidates,
      },
    };
  } finally {
    store.close();
  }
}

async function dayDecisions(parsed: ParsedArgs): Promise<{ decisions: DecisionView[] }> {
  const stateDir = stateDirOf(parsed.positional, 0);
  const store = openStore(stateDir);
  try {
    const rows = store.listDecisionRows();
    const decisions: DecisionView[] = rows.map(row => ({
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
    }));
    return { decisions };
  } finally {
    store.close();
  }
}

async function dayIssues(parsed: ParsedArgs): Promise<unknown> {
  const stateDir = stateDirOf(parsed.positional, 0);
  const config = await existingConfig(stateDir);
  const limit = flagNumber(parsed, 'limit', 1, 100000) ?? 500;
  const store = openStore(stateDir);
  try {
    const summary = buildCompactSummary(store, config);
    return {
      state: stateDir,
      progress: summary.progress,
      issueCounts: summary.issueCounts,
      issuesTotal: summary.issuesTotal,
      issues: summary.issues.slice(0, limit),
      refusedTotal: summary.refusedCount,
      refused: summary.refused.slice(0, limit),
      blockedSources: summary.blockedSources,
    };
  } finally {
    store.close();
  }
}

async function dayCert(parsed: ParsedArgs): Promise<unknown> {
  const stateDir = stateDirOf(parsed.positional, 0);
  const output = parsed.positional[1];
  const result = await certifyDay(stateDir);
  if (output) {
    const certificateBytes = await readFile(result.certificatePath);
    await writeOutput(output, certificateBytes);
    return { ...result, output: resolve(output) };
  }
  return result;
}

async function dayVerifyCert(parsed: ParsedArgs): Promise<unknown> {
  const certificatePath = parsed.positional[0];
  requireWire(certificatePath, 'schema', 'certificate path is required');
  const stateFlag = parsed.flags.get('state');
  const sourcesFlag = parsed.flags.get('sources');
  return verifyCertificateFile(resolve(certificatePath), {
    ...(typeof stateFlag === 'string' ? { stateDir: resolve(stateFlag) } : {}),
    ...(typeof sourcesFlag === 'string' ? { sourcesDir: resolve(sourcesFlag) } : {}),
  });
}

/** `review --state DIR --counter C --day D --minute M [--policy F] PATH…` */
export async function executeReviewAlias(args: string[]): Promise<unknown> {
  const parsed = parseArgs(args);
  const stateFlag = parsed.flags.get('state');
  requireWire(typeof stateFlag === 'string', 'schema', '--state is required');
  const stateDir = resolve(stateFlag);
  mkdirSync(stateDir, { recursive: true });
  const config = await configFromFlags(parsed);
  const paths = parsed.positional;
  requireWire(paths.length >= 1, 'schema', 'at least one day packet path or directory is required');
  const full = parsed.flags.get('full') === true;
  const reportPath = `${stateDir}/report.json`;
  const store = openStore(stateDir);
  try {
    store.ensureConfig(config);
    const expanded = await expandInputPaths(paths, stateDir);
    store.addSourcePaths(expanded);
    await store.ingest();
    forceGc();
    if (full) {
      const report = buildDayReport(store, config, { withMemory: true });
      await writeJsonAtomic(reportPath, report);
      return report;
    }
    const summary = buildCompactSummary(store, config, { withMemory: true });
    await writeJsonAtomic(reportPath, summary);
    return { ...summary, reportPath };
  } finally {
    store.close();
  }
}
