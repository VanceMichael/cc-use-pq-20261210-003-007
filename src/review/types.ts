import type { Policy, Refusal } from '../custody/case.js';
import type { Issue, Origin } from '../custody/intake.js';

export type { Policy, Refusal, Issue, Origin };

/** Compact source location for a record; the record digest is re-verifiable via `inspect`. */
export interface Location {
  counter: string;
  packet: string;
  packetDigest: string;
  ordinal: number;
  at: number;
}

export interface DayConfig {
  counter: string;
  day: string;
  minute: number;
  policy: Policy;
}

export type AttemptStatus = 'committed' | 'invalid' | 'exact-retry' | 'unreadable';

export interface SourceFault {
  kind: string;
  message: string;
  offset: number;
}

export interface SourceAttempt {
  at: string;
  digest: string | null;
  size: number;
  status: AttemptStatus;
  packet?: string;
  counter?: string;
  recordsUsable?: number;
  recordsDamaged?: number;
  batchSeq?: number;
  fault?: SourceFault;
}

export interface SourceRow {
  path: string;
  addedAt: string;
  enabled: boolean;
  retryRequested: boolean;
  latestDigest: string | null;
  latestSize: number | null;
  latestMtimeMs: number | null;
  latestStatus: AttemptStatus | null;
  latestBatch: number | null;
  attempts: SourceAttempt[];
}

export interface PacketRow {
  digest: string;
  counter: string;
  packet: string;
  size: number;
  parseOk: boolean;
  faultKind: string | null;
  faultMessage: string | null;
  faultOffset: number | null;
  sourcePaths: string[];
  firstBatch: number | null;
}

export interface IngestProgress {
  processedSources: number;
  batchesCommitted: number;
  recordsInserted: number;
  issuesInserted: number;
  sourcesTotal: number;
  sourcesDone: number;
  sourcesPending: number;
  sourcesFailed: number;
  paused: boolean;
}

export type HandoverState = 'arrived' | 'traveling' | 'overdue';

export interface HandoverRow {
  dispatch: string;
  item: string;
  seal: string;
  from: string;
  to: string;
  departedMinute: number;
  deadline: number;
  state: HandoverState;
  receipt: { id: string; minute: number } | null;
  dispatchOrigin: Location;
  receiptOrigin: Location | null;
  refusalIds: string[];
}

export type WaitingKind =
  | 'found-only'
  | 'count-needed'
  | 'count-absent'
  | 'receipt-due'
  | 'receipt-overdue'
  | 'claim';

export interface WaitingWindow {
  type: 'transfer-receipt' | 'count' | 'request';
  ref: string;
  startMinute: number;
  deadlineMinute: number | null;
  reviewMinute: number;
  state: 'open' | 'expired';
  minutesRemaining: number | null;
}

export interface WaitingRow {
  item: string;
  counter: string;
  kind: WaitingKind;
  detail: string;
  minute: number | null;
  window: WaitingWindow | null;
}

export interface SignoffRow {
  item: string;
  request: string;
  collectionEvent: string;
  minute: number;
  counter: string;
  seal: string;
  origin: Location;
}

export interface InventoryRow {
  held: number;
  unsealed: number;
  inTransit: number;
  overdue: number;
  absent: number;
  collected: number;
}

export type DecisionStatus = 'tentative' | 'confirmed' | 'invalidated';

export interface DecisionView {
  id: string;
  kind: 'tentative-signoff';
  item: string;
  request: string;
  minute: number;
  generation: string;
  basisProof: string;
  currentProof: string | null;
  status: DecisionStatus;
  createdAt: string;
  updatedAt: string;
  invalidationReason: string | null;
  detail: string | null;
}

export interface BlockedSource {
  path: string;
  digest: string | null;
  size: number | null;
  status: string;
  fault: SourceFault | null;
}

export interface DayProgress {
  sourcesTotal: number;
  sourcesProcessed: number;
  sourcesPending: number;
  sourcesFailed: number;
  sourceBytes: number;
  packetVersions: number;
  recordRows: number;
  issueRows: number;
}

export interface DayMemory {
  maxRssBytes: number;
  rssBytes: number;
}

export interface DayReport {
  format: 'DAYR1';
  counter: string;
  day: string;
  minute: number;
  policy: Policy;
  partial: boolean;
  generation: string;
  proof: string;
  generatedAt: string;
  progress: DayProgress;
  packetDigests: string[];
  exactRetries: number;
  repeatedEvents: number;
  intakeIssues: Issue[];
  refused: Refusal[];
  cases: DayCaseView[];
  inventory: Record<string, InventoryRow>;
  handovers: HandoverRow[];
  handoverTotals: { arrived: number; traveling: number; overdue: number; incoming: number; outgoing: number };
  signoffs: SignoffRow[];
  waiting: WaitingRow[];
  windows: WaitingWindow[];
  decisions: DecisionView[];
  blockedSources: BlockedSource[];
  memory?: DayMemory;
}

export interface DayCaseView {
  item: string;
  phase: 'unsealed' | 'held' | 'dispatched' | 'overdue' | 'collected';
  counter: string;
  seal: string | null;
  family: string;
  color: string;
  foundMinute: number;
  collectionEvent: string | null;
  collectionMinute: number | null;
  receiving: { counter: string; latestMinute: number } | null;
  lastCount: { minute: number; sight: 'seen' | 'absent' } | null;
  pickup: 'ready' | 'unclaimed' | 'ambiguous' | 'no-count' | 'absent' | 'transit' | 'closed' | 'unsealed';
  waiting: WaitingRow | null;
}

export interface DayCertificate {
  format: 'DAYC1';
  report: unknown;
  proof: string;
}
