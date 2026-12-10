import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fingerprint, WireFault } from '../wire/bytes.js';
import { boundedInput } from '../storage/files.js';
import { inspectRegister, type Inspection } from '../wire/register.js';
import { MAX_REGISTER_BYTES } from '../wire/register.js';
import type { DayConfig, IngestProgress, PacketRow, SourceAttempt, SourceFault, SourceRow } from './types.js';

export const DAY_DB_FILE = 'day.sqlite';
const BATCH_SOURCES = 8;
const MAX_ATTEMPTS_KEPT = 20;

const SCHEMA_SQL = `
create table if not exists meta (key text primary key, value text not null);
create table if not exists sources (
  path text primary key,
  added_at text not null,
  enabled integer not null default 1,
  retry_requested integer not null default 0,
  latest_digest text,
  latest_size integer,
  latest_mtime_ms real,
  latest_status text,
  latest_batch integer,
  attempts_json text not null default '[]'
);
create table if not exists packets (
  digest text primary key,
  counter text not null,
  packet text not null,
  size integer not null,
  parse_ok integer not null,
  fault_kind text,
  fault_message text,
  fault_offset integer,
  source_paths_json text not null default '[]',
  first_batch integer
);
create table if not exists records (
  id integer primary key autoincrement,
  packet_digest text not null,
  ordinal integer not null,
  byte_offset integer not null,
  event_id text not null,
  item text not null,
  minute integer not null,
  kind text not null,
  event_digest text not null,
  issuer_ok integer not null,
  event_blob blob not null,
  unique(packet_digest, ordinal)
);
create index if not exists idx_records_event on records(event_id);
create index if not exists idx_records_item_minute on records(item, minute);
create index if not exists idx_records_minute_id on records(minute, event_id);
create table if not exists issues (
  id integer primary key autoincrement,
  scope text not null,
  reason text not null,
  packet_digest text,
  packet text,
  counter text,
  ordinal integer,
  at_offset integer,
  event text,
  item text,
  detail text not null,
  created_batch integer
);
create index if not exists idx_issues_packet on issues(packet_digest, ordinal);
create table if not exists refusals (
  id integer primary key autoincrement,
  event_id text not null,
  item text not null,
  minute integer not null,
  reason text not null,
  origin_json text not null
);
create table if not exists batches (
  seq integer primary key,
  committed_at text not null,
  source_count integer not null,
  record_count integer not null,
  issue_count integer not null,
  bytes integer not null
);
create table if not exists decisions (
  id text primary key,
  kind text not null,
  item text not null,
  request text not null,
  minute integer not null,
  generation text not null,
  basis_proof text not null,
  snapshot_json text not null,
  status text not null,
  created_at text not null,
  updated_at text not null,
  invalidation_reason text,
  detail text,
  current_proof text
);
create table if not exists decision_events (
  id integer primary key autoincrement,
  decision_id text not null,
  at text not null,
  from_status text,
  to_status text not null,
  reason text,
  generation text
);
`;

interface IssueRow {
  id: number;
  scope: string;
  reason: string;
  packet_digest: string | null;
  packet: string | null;
  counter: string | null;
  ordinal: number | null;
  at_offset: number | null;
  event: string | null;
  item: string | null;
  detail: string;
  created_batch: number | null;
}

interface DecisionRow {
  id: string;
  kind: string;
  item: string;
  request: string;
  minute: number;
  generation: string;
  basis_proof: string;
  snapshot_json: string;
  status: string;
  created_at: string;
  updated_at: string;
  invalidation_reason: string | null;
  detail: string | null;
  current_proof: string | null;
}

function toFault(error: unknown): SourceFault {
  if (error instanceof WireFault) {
    return { kind: error.kind, message: error.message, offset: error.offset };
  }
  return { kind: 'input', message: error instanceof Error ? error.message : String(error), offset: 0 };
}

function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) {
    return fallback;
  }
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

/**
 * Durable, content-addressed review state.
 *
 * Each batch of sources commits in one SQLite transaction: packet records,
 * local issues, the source attempt and the batch marker become visible
 * together. A SIGKILL mid-batch leaves the transaction rolled back by the
 * journal, so resume reprocesses exactly that batch without duplicating
 * records. Packet bytes are parsed one file at a time; normalized event
 * blobs live in the database, so memory stays independent of the day size.
 */
export class DayStore {
  readonly dir: string;
  readonly db: DatabaseSync;

  private readonly insertRecordStmt;
  private readonly insertIssueStmt;
  private readonly insertBatchStmt;
  private readonly insertRefusalStmt;

  constructor(stateDir: string) {
    this.dir = stateDir;
    mkdirSync(stateDir, { recursive: true });
    const dbPath = join(stateDir, DAY_DB_FILE);
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA busy_timeout=10000');
    this.db.exec('PRAGMA journal_mode=DELETE');
    this.db.exec('PRAGMA synchronous=FULL');
    this.db.exec('PRAGMA cache_size=-4096');
    this.db.exec('PRAGMA temp_store=FILE');
    this.db.exec('PRAGMA mmap_size=0');
    this.db.exec(SCHEMA_SQL);

    this.insertRecordStmt = this.db.prepare(
      'insert into records(packet_digest, ordinal, byte_offset, event_id, item, minute, kind, event_digest, issuer_ok, event_blob) values (?,?,?,?,?,?,?,?,?,?)',
    );
    this.insertIssueStmt = this.db.prepare(
      'insert into issues(scope, reason, packet_digest, packet, counter, ordinal, at_offset, event, item, detail, created_batch) values (?,?,?,?,?,?,?,?,?,?,?)',
    );
    this.insertBatchStmt = this.db.prepare(
      'insert into batches(seq, committed_at, source_count, record_count, issue_count, bytes) values (?,?,?,?,?,?)',
    );
    this.insertRefusalStmt = this.db.prepare(
      'insert into refusals(event_id, item, minute, reason, origin_json) values (?,?,?,?,?)',
    );
  }

  close(): void {
    this.db.close();
  }

  getConfig(): DayConfig | null {
    const row = this.db.prepare('select value from meta where key = ?').get('config') as { value: string } | undefined;
    return row ? parseJson<DayConfig | null>(row.value, null) : null;
  }

  ensureConfig(config: DayConfig): void {
    const existing = this.getConfig();
    if (existing) {
      if (
        existing.counter !== config.counter ||
        existing.day !== config.day ||
        existing.minute !== config.minute ||
        JSON.stringify(existing.policy) !== JSON.stringify(config.policy)
      ) {
        throw new WireFault('schema', 'state directory already belongs to a different counter, day, minute or policy', 0);
      }
      return;
    }
    this.db.prepare('insert into meta(key, value) values (?,?)').run('config', JSON.stringify(config));
  }

  addSourcePaths(paths: readonly string[]): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      "insert into sources(path, added_at, enabled, retry_requested, attempts_json) values (?,?,1,0,'[]') on conflict(path) do nothing",
    );
    for (const path of paths) {
      stmt.run(path, now);
    }
  }

  listSources(): SourceRow[] {
    const rows = this.db.prepare('select * from sources order by rowid').all() as Record<string, unknown>[];
    return rows.map(row => this.mapSource(row));
  }

  private mapSource(row: Record<string, unknown>): SourceRow {
    const attempts = parseJson<SourceAttempt[]>(String(row.attempts_json ?? '[]'), []);
    return {
      path: String(row.path),
      addedAt: String(row.added_at),
      enabled: Number(row.enabled) === 1,
      retryRequested: Number(row.retry_requested) === 1,
      latestDigest: row.latest_digest === null || row.latest_digest === undefined ? null : String(row.latest_digest),
      latestSize: row.latest_size === null || row.latest_size === undefined ? null : Number(row.latest_size),
      latestMtimeMs: row.latest_mtime_ms === null || row.latest_mtime_ms === undefined ? null : Number(row.latest_mtime_ms),
      latestStatus: (row.latest_status as SourceRow['latestStatus']) ?? null,
      latestBatch: row.latest_batch === null || row.latest_batch === undefined ? null : Number(row.latest_batch),
      attempts,
    };
  }

  setEnabled(path: string, enabled: boolean): SourceRow {
    const result = this.db.prepare('update sources set enabled = ? where path = ?').run(enabled ? 1 : 0, path);
    if (Number(result.changes) === 0) {
      throw new WireFault('value', `source is not part of the review roster: ${path}`, 0);
    }
    const row = this.db.prepare('select * from sources where path = ?').get(path) as Record<string, unknown>;
    return this.mapSource(row);
  }

  requestRetry(paths: readonly string[] | null, allFailed: boolean): number {
    if (paths && paths.length > 0) {
      const stmt = this.db.prepare('update sources set retry_requested = 1 where path = ?');
      let changes = 0;
      for (const path of paths) {
        changes += Number(stmt.run(path).changes);
      }
      return changes;
    }
    if (allFailed) {
      const result = this.db
        .prepare("update sources set retry_requested = 1 where enabled = 1 and latest_status in ('invalid','unreadable')")
        .run();
      return Number(result.changes);
    }
    return 0;
  }

  listPackets(): PacketRow[] {
    const rows = this.db.prepare('select * from packets').all() as Record<string, unknown>[];
    return rows.map(row => ({
      digest: String(row.digest),
      counter: String(row.counter),
      packet: String(row.packet),
      size: Number(row.size),
      parseOk: Number(row.parse_ok) === 1,
      faultKind: row.fault_kind ? String(row.fault_kind) : null,
      faultMessage: row.fault_message ? String(row.fault_message) : null,
      faultOffset: row.fault_offset === null || row.fault_offset === undefined ? null : Number(row.fault_offset),
      sourcePaths: parseJson<string[]>(String(row.source_paths_json ?? '[]'), []),
      firstBatch: row.first_batch === null || row.first_batch === undefined ? null : Number(row.first_batch),
    }));
  }

  listIssueRows(): IssueRow[] {
    return this.db.prepare('select * from issues order by id').all() as unknown as IssueRow[];
  }

  insertRefusal(eventId: string, item: string, minute: number, reason: string, originJson: string): void {
    this.insertRefusalStmt.run(eventId, item, minute, reason, originJson);
  }

  listRefusalRows(): { event_id: string; item: string; minute: number; reason: string; origin_json: string }[] {
    return this.db.prepare('select * from refusals order by id').all() as {
      event_id: string; item: string; minute: number; reason: string; origin_json: string;
    }[];
  }

  putDecision(input: {
    id: string;
    item: string;
    request: string;
    minute: number;
    generation: string;
    basisProof: string;
    snapshotJson: string;
    status: string;
    detail: string | null;
  }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `insert into decisions(id, kind, item, request, minute, generation, basis_proof, snapshot_json, status, created_at, updated_at, invalidation_reason, detail, current_proof)
         values (?, 'tentative-signoff', ?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?, null)
         on conflict(id) do update set status = excluded.status, updated_at = excluded.updated_at,
           invalidation_reason = excluded.invalidation_reason, detail = excluded.detail, current_proof = excluded.current_proof`,
      )
      .run(
        input.id, input.item, input.request, input.minute, input.generation, input.basisProof,
        input.snapshotJson, input.status, now, now, input.detail,
      );
  }

  updateDecision(id: string, status: string, reason: string | null, currentProof: string | null): void {
    const now = new Date().toISOString();
    const previous = this.db.prepare('select status from decisions where id = ?').get(id) as { status: string } | undefined;
    this.db
      .prepare('update decisions set status = ?, invalidation_reason = ?, current_proof = ?, updated_at = ? where id = ?')
      .run(status, reason, currentProof, now, id);
    this.db
      .prepare('insert into decision_events(decision_id, at, from_status, to_status, reason, generation) values (?,?,?,?,?,?)')
      .run(id, now, previous?.status ?? null, status, reason, null);
  }

  listDecisionRows(): DecisionRow[] {
    return this.db.prepare('select * from decisions order by created_at, id').all() as unknown as DecisionRow[];
  }

  dayProgress(): {
    sourcesTotal: number;
    sourcesProcessed: number;
    sourcesPending: number;
    sourcesFailed: number;
    sourceBytes: number;
    packetVersions: number;
    recordRows: number;
    issueRows: number;
  } {
    const sources = this.listSources();
    const enabled = sources.filter(source => source.enabled);
    const processed = enabled.filter(source => source.attempts.length > 0);
    const failed = enabled.filter(source => source.latestStatus === 'invalid' || source.latestStatus === 'unreadable');
    const sourceBytes = processed.reduce((sum, source) => sum + (source.latestSize ?? 0), 0);
    const packetVersions = Number((this.db.prepare('select count(*) as c from packets').get() as { c: number }).c);
    const recordRows = Number((this.db.prepare('select count(*) as c from records').get() as { c: number }).c);
    const issueRows = Number((this.db.prepare('select count(*) as c from issues').get() as { c: number }).c);
    return {
      sourcesTotal: enabled.length,
      sourcesProcessed: processed.length,
      sourcesPending: enabled.length - processed.length,
      sourcesFailed: failed.length,
      sourceBytes,
      packetVersions,
      recordRows,
      issueRows,
    };
  }

  /**
   * Processes every roster source that is new, changed, failed-and-retried or
   * explicitly requested. Committed batches are the resume boundary: a crashed
   * or stopped run simply calls this again and skips durable sources.
   */
  async ingest(options: { maxBatches?: number; retryFailed?: boolean } = {}): Promise<IngestProgress> {
    const sources = this.listSources();
    const queue: SourceRow[] = [];
    for (const source of sources) {
      if (!source.enabled) {
        continue;
      }
      if (source.retryRequested || (options.retryFailed && source.latestStatus === 'invalid')) {
        queue.push(source);
        continue;
      }
      if (source.attempts.length === 0 || source.latestDigest === null) {
        queue.push(source);
        continue;
      }
      const statEntry = await stat(source.path).catch(() => null);
      if (
        statEntry &&
        statEntry.isFile() &&
        source.latestSize === statEntry.size &&
        source.latestMtimeMs !== null &&
        Math.abs(source.latestMtimeMs - statEntry.mtimeMs) <= 0.001
      ) {
        continue;
      }
      queue.push(source);
    }

    const maxBatches = options.maxBatches ?? Number.POSITIVE_INFINITY;
    let batchesCommitted = 0;
    let recordsInserted = 0;
    let issuesInserted = 0;
    let processedSources = 0;

    for (let index = 0; index < queue.length; index += BATCH_SOURCES) {
      if (batchesCommitted >= maxBatches) {
        break;
      }
      const chunk = queue.slice(index, index + BATCH_SOURCES);
      const seq = this.nextBatchSeq();
      const counters = { records: 0, issues: 0, bytes: 0 };
      this.db.exec('BEGIN');
      try {
        for (const source of chunk) {
          await this.processSource(source, seq, counters);
          processedSources++;
        }
        this.insertBatchStmt.run(
          seq,
          new Date().toISOString(),
          chunk.length,
          counters.records,
          counters.issues,
          counters.bytes,
        );
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
      batchesCommitted++;
      recordsInserted += counters.records;
      issuesInserted += counters.issues;
    }

    const progress = this.dayProgress();
    return {
      processedSources,
      batchesCommitted,
      recordsInserted,
      issuesInserted,
      sourcesTotal: progress.sourcesTotal,
      sourcesDone: progress.sourcesProcessed,
      sourcesPending: progress.sourcesPending,
      sourcesFailed: progress.sourcesFailed,
      paused: batchesCommitted >= maxBatches && processedSources < queue.length,
    };
  }

  private nextBatchSeq(): number {
    const row = this.db.prepare('select coalesce(max(seq), -1) as seq from batches').get() as { seq: number };
    return Number(row.seq) + 1;
  }

  private getPacket(digest: string): PacketRow | null {
    const row = this.db.prepare('select * from packets where digest = ?').get(digest) as Record<string, unknown> | undefined;
    if (!row) {
      return null;
    }
    return {
      digest: String(row.digest),
      counter: String(row.counter),
      packet: String(row.packet),
      size: Number(row.size),
      parseOk: Number(row.parse_ok) === 1,
      faultKind: row.fault_kind ? String(row.fault_kind) : null,
      faultMessage: row.fault_message ? String(row.fault_message) : null,
      faultOffset: row.fault_offset == null ? null : Number(row.fault_offset),
      sourcePaths: parseJson<string[]>(String(row.source_paths_json ?? '[]'), []),
      firstBatch: row.first_batch == null ? null : Number(row.first_batch),
    };
  }

  private mergePacketSource(digest: string, path: string): void {
    const packet = this.getPacket(digest);
    if (!packet) {
      return;
    }
    if (!packet.sourcePaths.includes(path)) {
      packet.sourcePaths.push(path);
      this.db.prepare('update packets set source_paths_json = ? where digest = ?').run(JSON.stringify(packet.sourcePaths), digest);
    }
  }

  private insertIssueRow(row: {
    scope: string;
    reason: string;
    packetDigest: string | null;
    packet: string | null;
    counter: string | null;
    ordinal: number | null;
    atOffset: number | null;
    event: string | null;
    item: string | null;
    detail: string;
    batchSeq: number | null;
  }): void {
    this.insertIssueStmt.run(
      row.scope, row.reason, row.packetDigest, row.packet, row.counter, row.ordinal, row.atOffset,
      row.event, row.item, row.detail, row.batchSeq,
    );
  }

  private recordAttempt(source: SourceRow, attempt: SourceAttempt, seq: number, current?: { digest: string | null; size: number; mtimeMs: number | null }): void {
    const attempts = [attempt, ...source.attempts].slice(0, MAX_ATTEMPTS_KEPT);
    const digest = current?.digest ?? attempt.digest ?? source.latestDigest;
    const size = current?.size ?? attempt.size ?? source.latestSize ?? 0;
    const mtimeMs = current?.mtimeMs ?? source.latestMtimeMs;
    this.db
      .prepare(
        `update sources set latest_digest = ?, latest_size = ?, latest_mtime_ms = ?, latest_status = ?,
           latest_batch = ?, retry_requested = 0, attempts_json = ? where path = ?`,
      )
      .run(digest, size, mtimeMs, attempt.status, seq, JSON.stringify(attempts), source.path);
  }

  private async processSource(
    source: SourceRow,
    seq: number,
    counters: { records: number; issues: number; bytes: number },
  ): Promise<void> {
    const now = new Date().toISOString();
    const statEntry = await stat(source.path).catch(() => null);
    const mtimeMs = statEntry?.mtimeMs ?? null;

    let raw: Buffer;
    try {
      raw = await boundedInput(source.path, MAX_REGISTER_BYTES);
    } catch (error) {
      const fault = toFault(error);
      counters.issues++;
      this.insertIssueRow({
        scope: 'local', reason: 'invalid-packet', packetDigest: null, packet: null, counter: null,
        ordinal: null, atOffset: fault.offset, event: null, item: null,
        detail: `cannot read original: ${fault.message}`, batchSeq: seq,
      });
      const attempt: SourceAttempt = { at: now, digest: null, size: statEntry?.size ?? 0, status: 'unreadable', fault };
      this.recordAttempt(source, attempt, seq, { digest: null, size: statEntry?.size ?? 0, mtimeMs });
      return;
    }

    const digest = fingerprint(raw);
    const size = raw.length;
    counters.bytes += size;

    const known = this.getPacket(digest);
    if (known) {
      this.mergePacketSource(digest, source.path);
      const attempt: SourceAttempt = {
        at: now, digest, size,
        status: known.parseOk ? 'exact-retry' : 'invalid',
        batchSeq: seq,
      };
      if (known.parseOk) {
        attempt.packet = known.packet;
        attempt.counter = known.counter;
      } else if (known.faultKind) {
        attempt.fault = { kind: known.faultKind, message: known.faultMessage ?? '', offset: known.faultOffset ?? 0 };
      }
      this.recordAttempt(source, attempt, seq, { digest, size, mtimeMs });
      return;
    }

    let inspection: Inspection;
    try {
      inspection = inspectRegister(raw);
    } catch (error) {
      const fault = toFault(error);
      this.db
        .prepare(
          `insert into packets(digest, counter, packet, size, parse_ok, fault_kind, fault_message, fault_offset, source_paths_json, first_batch)
           values (?, '', '', ?, 0, ?, ?, ?, ?, ?)`,
        )
        .run(digest, size, fault.kind, fault.message, fault.offset, JSON.stringify([source.path]), seq);
      counters.issues++;
      this.insertIssueRow({
        scope: 'local', reason: 'invalid-packet', packetDigest: digest, packet: null, counter: null,
        ordinal: null, atOffset: fault.offset, event: null, item: null, detail: fault.message, batchSeq: seq,
      });
      const attempt: SourceAttempt = { at: now, digest, size, status: 'invalid', batchSeq: seq, fault };
      this.recordAttempt(source, attempt, seq, { digest, size, mtimeMs });
      return;
    }

    this.db
      .prepare(
        `insert into packets(digest, counter, packet, size, parse_ok, fault_kind, fault_message, fault_offset, source_paths_json, first_batch)
         values (?, ?, ?, ?, 1, null, null, null, ?, ?)`,
      )
      .run(digest, inspection.counter, inspection.packet, size, JSON.stringify([source.path]), seq);

    let usable = 0;
    let damaged = 0;
    for (const record of inspection.records) {
      if (record.status === 'damaged') {
        damaged++;
        counters.issues++;
        this.insertIssueRow({
          scope: 'local', reason: 'record-damaged', packetDigest: digest, packet: inspection.packet,
          counter: inspection.counter, ordinal: record.ordinal, atOffset: record.fault.offset,
          event: null, item: null, detail: record.fault.reason, batchSeq: seq,
        });
        continue;
      }
      const event = record.event;
      const issuer = event.kind === 'dispatch' ? event.from : event.counter;
      const blob = Buffer.from(raw.subarray(record.at, record.at + record.length));
      this.insertRecordStmt.run(
        digest, record.ordinal, record.at, event.id, event.item, event.minute, event.kind,
        record.actual, issuer === inspection.counter ? 1 : 0, blob,
      );
      counters.records++;
      usable++;
      if (issuer !== inspection.counter) {
        counters.issues++;
        this.insertIssueRow({
          scope: 'local', reason: 'wrong-counter', packetDigest: digest, packet: inspection.packet,
          counter: inspection.counter, ordinal: record.ordinal, atOffset: record.at,
          event: event.id, item: event.item, detail: 'record was issued at a different counter', batchSeq: seq,
        });
      }
    }

    const attempt: SourceAttempt = {
      at: now, digest, size, status: 'committed', packet: inspection.packet, counter: inspection.counter,
      recordsUsable: usable, recordsDamaged: damaged, batchSeq: seq,
    };
    this.recordAttempt(source, attempt, seq, { digest, size, mtimeMs });
  }
}
