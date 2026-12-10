import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_POLICY } from '../src/custody/docket.js';
import type { Policy } from '../src/custody/case.js';
import { assemble } from '../src/custody/intake.js';
import { replay, reportMatch } from '../src/custody/case.js';
import type { Collect, Counted, Dispatch, Found, Receive, RequestSlip, Sealed } from '../src/wire/event.js';
import { packRegister } from '../src/wire/register.js';

export interface DaySampleOptions {
  /** Directory that receives the packet files (created). */
  outDir: string;
  /** Generate at least this many original bytes (default 64 MiB). */
  targetBytes?: number;
  /** Generate exactly this many item cases instead of filling targetBytes. */
  cases?: number;
  /** Cases grouped into one booklet bucket (must keep packets <= 240 events). */
  bucketSize?: number;
  /** Padding bytes added to each unique mark to size the sample realistically. */
  markPadding?: number;
  /** Fixed padding appended to identifiers to approach the wire field budgets. */
  idPadding?: number;
  /** Counter that performs the end-of-day review (receiving/claim counter). */
  reviewCounter?: string;
  /** Origin counter that picks up and seals the items. */
  originCounter?: string;
  policy?: Policy;
}

export interface DaySample {
  dir: string;
  files: string[];
  bytes: number;
  packetCount: number;
  recordCount: number;
  caseCount: number;
  reviewMinute: number;
  policy: Policy;
  reviewCounter: string;
  originCounter: string;
  /** Per-case schedule minutes, useful for assertions. */
  lastCollectMinute: number;
}

const MIB = 1024 * 1024;

/** Stable, wire-valid identifiers for one synthetic case (padded toward budgets). */
function caseIds(i: number, idPadding: number) {
  const pad = '-'.concat('x'.repeat(idPadding));
  return {
    item: `item-${i}${pad}`,
    seal: `seal-${i}${pad}`,
    found: `f-found-${i}${pad}`,
    sealed: `f-seal-${i}${pad}`,
    dispatch: `ship-${i}${pad}`,
    receive: `arrive-${i}${pad}`,
    count: `count-${i}${pad}`,
    request: `claim-${i}${pad}`,
    collect: `take-${i}${pad}`,
    family: `fam-${i}${pad}`,
    color: `col-${i}${pad}`,
  };
}

/**
 * Builds a realistic one-counter day as genuine LFR1 register booklets: every
 * item's found/seal/dispatch records live in the origin counter's booklet and
 * receive/count/request/collect records in the review counter's booklets, so
 * one item's chain really spans several small files. Sign-off reports are
 * computed with the same match rule the reviewer replays.
 *
 * The generator is intentionally streaming per bucket: only one bucket's
 * packets are alive at a time.
 */
export async function generateDaySample(options: DaySampleOptions): Promise<DaySample> {
  const {
    outDir,
    targetBytes = 64 * MIB,
    cases: fixedCases,
    bucketSize = 72,
    markPadding = 34,
    idPadding = 18,
    reviewCounter = 'gallery',
    originCounter = 'foyer',
    policy = DEFAULT_POLICY,
  } = options;
  await mkdir(outDir, { recursive: true });

  const files: string[] = [];
  let bytes = 0;
  let packetCount = 0;
  let recordCount = 0;
  let caseCount = 0;
  let bucket = 0;
  let lastCollectMinute = 0;

  const shouldContinue = (): boolean => {
    if (fixedCases !== undefined) {
      return caseCount < fixedCases;
    }
    return bytes < targetBytes;
  };

  while (shouldContinue()) {
    const startIndex = caseCount;
    const localCount = fixedCases === undefined
      ? bucketSize
      : Math.min(bucketSize, fixedCases - caseCount);
    if (localCount <= 0) {
      break;
    }

    const foyerEvents: SampleEvent[] = [];
    const galleryInEvents: SampleEvent[] = [];

    for (let local = 0; local < localCount; local++) {
      const i = startIndex + local;
      const base = 1 + i * 16;
      lastCollectMinute = base + 15;
      const ids = caseIds(i, idPadding);
      const mark = (slot: number): string => `mk${i}-${slot}-${'a'.repeat(markPadding)}`;
      const marks = [0, 1, 2, 3, 4, 5].map(mark);
      const item = ids.item;
      const seal = ids.seal;
      const found: Found = {
        id: ids.found, item, kind: 'found', minute: base, counter: originCounter,
        family: ids.family, color: ids.color, marks,
      };
      const sealed: Sealed = {
        id: ids.sealed, item, kind: 'sealed', minute: base + 1, counter: originCounter, seal,
      };
      const dispatch: Dispatch = {
        id: ids.dispatch, item, kind: 'dispatch', minute: base + 2, from: originCounter, to: reviewCounter,
        seal, until: base + 32,
      };
      const received: import('../src/wire/event.js').Receive = {
        id: ids.receive, item, kind: 'receive', minute: base + 12, counter: reviewCounter,
        dispatch: ids.dispatch, seal,
      };
      const counted: Counted = {
        id: ids.count, item, kind: 'count', minute: base + 13, counter: reviewCounter,
        seal, sight: 'seen',
      };
      const request: RequestSlip = {
        id: ids.request, item, kind: 'request', minute: base + 14, counter: reviewCounter,
        family: ids.family, color: ids.color, marks,
      };
      foyerEvents.push(found, sealed, dispatch);
      galleryInEvents.push(received, counted, request);
      caseCount++;
    }

    // Pack the complete bucket booklets.
    const foyerPacket = packRegister(originCounter, `b${String(bucket).padStart(4, '0')}-foyer`, foyerEvents);
    const galleryInPacket = packRegister(reviewCounter, `b${String(bucket).padStart(4, '0')}-gallery-in`, galleryInEvents);

    const collects: Collect[] = [];
    for (let local = 0; local < localCount; local++) {
      const i = startIndex + local;
      const base = 1 + i * 16;
      const ids = caseIds(i, idPadding);
      collects.push({
        id: ids.collect, item: ids.item, kind: 'collect', minute: base + 15,
        counter: reviewCounter, seal: ids.seal, request: ids.request,
        report: '0'.repeat(64),
      });
    }

    // One intake/replay per bucket; each case's proof is evaluated at its own
    // collect minute with the same rule path the day reviewer uses.
    const intake = assemble([foyerPacket, galleryInPacket]);
    for (let local = 0; local < localCount; local++) {
      const i = startIndex + local;
      const base = 1 + i * 16;
      const requestId = caseIds(i, idPadding).request;
      const desk = replay(intake, policy, base + 15);
      const request = desk.requests.get(requestId);
      if (!request) {
        throw new Error(`generator: missing request ${requestId}`);
      }
      const proof = reportMatch(desk, request, base + 15).proof;
      collects[local] = { ...collects[local]!, report: proof };
    }
    const galleryOutPacket = packRegister(reviewCounter, `b${String(bucket).padStart(4, '0')}-gallery-out`, collects);

    const written: [string, Buffer][] = [
      [`b${String(bucket).padStart(4, '0')}-foyer.bin`, foyerPacket],
      [`b${String(bucket).padStart(4, '0')}-gallery-in.bin`, galleryInPacket],
      [`b${String(bucket).padStart(4, '0')}-gallery-out.bin`, galleryOutPacket],
    ];
    for (const [name, data] of written) {
      const path = join(outDir, name);
      await writeFile(path, data);
      files.push(path);
      bytes += data.length;
      packetCount++;
      recordCount += name.endsWith('foyer.bin')
        ? foyerEvents.length
        : name.endsWith('in.bin')
          ? galleryInEvents.length
          : collects.length;
    }
    bucket++;
  }

  return {
    dir: outDir,
    files,
    bytes,
    packetCount,
    recordCount,
    caseCount,
    reviewMinute: lastCollectMinute + 20,
    policy,
    reviewCounter,
    originCounter,
    lastCollectMinute,
  };
}

type SampleEvent = Found | Sealed | Dispatch | Receive | Counted | RequestSlip | Collect;
