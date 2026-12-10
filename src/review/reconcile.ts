import {
  applyOrderedEntry,
  phase,
  reportMatch,
  type CustodyState,
  type MatchUniverse,
  type MatchReport,
  type OrderedEntry,
  type Refusal,
} from '../custody/case.js';
import type { Policy } from '../custody/case.js';
import type { Issue, Origin } from '../custody/intake.js';
import { decodeEvent } from '../wire/event.js';
import { readFileSync } from 'node:fs';
import { WireFault } from '../wire/bytes.js';
import { canonicalFingerprint } from './canonical.js';
import type { DayStore } from './store.js';
import type {
  DayCaseView,
  DayConfig,
  DayReport,
  HandoverRow,
  HandoverState,
  InventoryRow,
  Location,
  WaitingRow,
  WaitingWindow,
} from './types.js';

interface CursorRow {
  [key: string]: unknown;
}

class CompactCase implements CustodyState {
  id: string;
  found: CustodyState['found'];
  place: string;
  seal: string | null = null;
  transfer: CustodyState['transfer'] = null;
  collected: CustodyState['collected'] = null;
  lastCount: CustodyState['lastCount'] = null;
  sealedMinute: number | null = null;
  collectLocation: Location | null = null;

  constructor(found: CustodyState['found']) {
    this.id = found.item;
    this.found = found;
    this.place = found.counter;
  }
}

interface ReduceResult {
  universe: MatchUniverse<CompactCase>;
  refusals: Refusal[];
  handovers: Map<string, HandoverRow>;
  /** Lean counter pairs for handovers that reached an accepted receipt (compact scale path). */
  arrivedPairs: { from: string; to: string }[];
  /** Aggregate tallies for terminal (collected/arrived) outcomes in prune mode. */
  pruned: {
    collectedByCounter: Record<string, number>;
    collectedRequestByItem: Map<string, string>;
    arrivedTotals: { arrived: number; incoming: number; outgoing: number };
  } | null;
}

const EMPTY_CANDIDATES: CompactCase[] = [];

function indexKey(counter: string, family: string, color: string): string {
  return `${counter}\u0000${family}\u0000${color}`;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(',');
}

function admittedSql(active: string[], blocked: string[], untilMinute?: number): { sql: string; params: (string | number)[] } {
  const params: (string | number)[] = [...active, ...blocked];
  const activeClause = active.length > 0 ? `r.packet_digest IN (${placeholders(active.length)})` : '1=0';
  const blockedClause = blocked.length > 0 ? `r.packet_digest NOT IN (${placeholders(blocked.length)})` : '1=1';
  const untilClause = untilMinute === undefined ? '' : ' AND minute <= ?';
  if (untilMinute !== undefined) {
    params.push(untilMinute);
  }
  const sql = `
    WITH accepted AS (
      SELECT r.packet_digest, r.ordinal, r.byte_offset, r.event_id, r.item, r.minute, r.kind,
             r.event_digest, r.event_blob, p.counter AS p_counter, p.packet AS p_packet
      FROM records r JOIN packets p ON p.digest = r.packet_digest
      WHERE ${activeClause} AND p.parse_ok = 1 AND r.issuer_ok = 1 AND ${blockedClause}
    ),
    ev_groups AS (
      SELECT event_id, COUNT(*) AS c, COUNT(DISTINCT event_digest) AS dc FROM accepted GROUP BY event_id
    ),
    ev_conflict AS (SELECT event_id FROM ev_groups WHERE dc > 1),
    ev_survive AS (
      SELECT packet_digest, ordinal, byte_offset, event_id, item, minute, kind, event_digest,
             event_blob, p_counter, p_packet
      FROM (
        SELECT a.*, ROW_NUMBER() OVER (PARTITION BY event_id ORDER BY packet_digest, ordinal) AS rn
        FROM accepted a
        WHERE a.event_id NOT IN (SELECT event_id FROM ev_conflict)
      ) WHERE rn = 1
    ),
    im_groups AS (SELECT item, minute FROM ev_survive GROUP BY item, minute HAVING COUNT(*) > 1),
    im_conflict AS (SELECT item, minute FROM im_groups)
    SELECT packet_digest, ordinal, byte_offset, event_id, item, minute, kind, event_digest,
           event_blob, p_counter, p_packet
    FROM ev_survive
    WHERE NOT EXISTS (SELECT 1 FROM im_conflict c WHERE c.item = ev_survive.item AND c.minute = ev_survive.minute)
      ${untilClause}
    ORDER BY minute ASC, event_id ASC`;
  return { sql, params };
}

/**
 * Fast admission query for the common case where every accepted event id is
 * unique: no ROW_NUMBER dedup window is needed, which avoids a second large
 * sort over the whole day. Item/minute order conflicts are still excluded.
 */
function admittedUniqueSql(active: string[], blocked: string[], untilMinute?: number): { sql: string; params: (string | number)[] } {
  const params: (string | number)[] = [...active, ...blocked];
  const activeClause = active.length > 0 ? `r.packet_digest IN (${placeholders(active.length)})` : '1=0';
  const blockedClause = blocked.length > 0 ? `r.packet_digest NOT IN (${placeholders(blocked.length)})` : '1=1';
  const untilClause = untilMinute === undefined ? '' : ' AND minute <= ?';
  if (untilMinute !== undefined) {
    params.push(untilMinute);
  }
  const sql = `
    WITH accepted AS (
      SELECT r.packet_digest, r.ordinal, r.byte_offset, r.event_id, r.item, r.minute, r.kind,
             r.event_digest, r.event_blob, p.counter AS p_counter, p.packet AS p_packet
      FROM records r JOIN packets p ON p.digest = r.packet_digest
      WHERE ${activeClause} AND p.parse_ok = 1 AND r.issuer_ok = 1 AND ${blockedClause}
    ),
    im_conflict AS (SELECT item, minute FROM accepted GROUP BY item, minute HAVING COUNT(*) > 1)
    SELECT packet_digest, ordinal, byte_offset, event_id, item, minute, kind, event_digest,
           event_blob, p_counter, p_packet
    FROM accepted
    WHERE NOT EXISTS (SELECT 1 FROM im_conflict c WHERE c.item = accepted.item AND c.minute = accepted.minute)
      ${untilClause}
    ORDER BY minute ASC, event_id ASC`;
  return { sql, params };
}

function rowOrigin(row: CursorRow): Origin {
  return {
    counter: String(row.p_counter),
    packet: String(row.p_packet),
    packetDigest: String(row.packet_digest),
    ordinal: Number(row.ordinal),
    byteOffset: Number(row.byte_offset),
    eventDigest: String(row.event_digest),
  };
}

/**
 * Lean location for settlement rows. Packet identity strings repeat for every
 * record of a booklet, so they are interned to one JS string per digest.
 */
function rowLocation(row: CursorRow, intern: (value: string) => string): Location {
  return {
    counter: intern(String(row.p_counter)),
    packet: intern(String(row.p_packet)),
    packetDigest: intern(String(row.packet_digest)),
    ordinal: Number(row.ordinal),
    at: Number(row.byte_offset),
  };
}

function createInterner(): (value: string) => string {
  const cache = new Map<string, string>();
  return (value: string): string => {
    const existing = cache.get(value);
    if (existing !== undefined) {
      return existing;
    }
    cache.set(value, value);
    return value;
  };
}

/**
 * Streams the globally reconciled, ordered admission stream through the same
 * rule functions as `replay`. Only per-item compact custody state is retained;
 * every record blob is decoded one at a time.
 */
function reduceStream(
  store: DayStore,
  config: DayConfig,
  active: string[],
  blocked: Set<string>,
  untilMinute?: number,
  options: { pruneTerminal?: boolean; uniqueFast?: boolean } = {},
): ReduceResult {
  const pruneTerminal = options.pruneTerminal === true;
  const cases = new Map<string, CompactCase>();
  const requests = new Map();
  const refusals: Refusal[] = [];
  const handovers = new Map<string, HandoverRow>();
  const arrivedPairs: { from: string; to: string }[] = [];
  const familyIndex = new Map<string, Set<CompactCase>>();
  const sealIndex = new Map<string, CompactCase>();
  const collectedIds = new Set<string>();
  const pruned = pruneTerminal
    ? {
        collectedByCounter: {} as Record<string, number>,
        collectedRequestByItem: new Map<string, string>(),
        arrivedTotals: { arrived: 0, incoming: 0, outgoing: 0 },
      }
    : null;

  const universe: MatchUniverse<CompactCase> = {
    policy: config.policy,
    cases,
    requests,
    sealIndex,
    candidateStates(request) {
      return familyIndex.get(indexKey(request.counter, request.family, request.color)) ?? EMPTY_CANDIDATES;
    },
  };

  const filters: ReconcileFilters = { active, blocked: [...blocked] };
  const useUniqueFastPath = options.uniqueFast ?? eventIdsAreUnique(store, filters);
  const { sql, params } = useUniqueFastPath
    ? admittedUniqueSql(active, [...blocked], untilMinute)
    : admittedSql(active, [...blocked], untilMinute);
  const statement = store.db.prepare(sql);
  const cursor = statement.iterate(...params) as Iterable<CursorRow>;
  const intern = createInterner();
  let rowCount = 0;
  const gcEvery = Number(process.env.DAY_GC_EVERY ?? 512) || 0;

  for (const row of cursor) {
    // Long batch streams allocate heavily per record; when the runtime exposes
    // GC (e.g. --expose-gc used by the acceptance runner), reclaim churn
    // periodically so resident memory tracks the small live working set.
    rowCount++;
    if (gcEvery > 0 && rowCount % gcEvery === 0) {
      (globalThis as unknown as { gc?: () => void }).gc?.();
    }
    const location = rowLocation(row, intern);
    const event = decodeEvent(Buffer.from(row.event_blob as Uint8Array));
    // Low-cardinality counter strings repeat across hundreds of thousands of
    // records; share one JS string per value instead of retaining copies.
    if ('counter' in event && typeof (event as { counter?: string }).counter === 'string') {
      (event as { counter: string }).counter = intern((event as { counter: string }).counter);
    }
    if (event.kind === 'dispatch') {
      event.from = intern(event.from);
      event.to = intern(event.to);
    }
    // The full Origin (including the per-record digest) is built only if this
    // event is refused; accepted rows only need the lean Location.
    const entry: OrderedEntry = { event };
    const existing = cases.get(event.item);
    const placeBefore = existing?.place;

    const refuseEntry = (_rejected: OrderedEntry, reason: string): void => {
      const origin = rowOrigin(row);
      refusals.push({ id: event.id, item: event.item, minute: event.minute, reason, origin });
      if (event.kind === 'receive') {
        handovers.get(event.dispatch)?.refusalIds.push(event.id);
      }
    };

    // Compact scale path: collected items no longer keep a full state. Later
    // events reproduce the exact refusal reasons the full replay would emit.
    if (pruneTerminal && collectedIds.has(event.item)) {
      refuseEntry(
        entry,
        event.kind === 'found' ? 'item already has a found record' : 'item has already been collected',
      );
      continue;
    }

    applyOrderedEntry(
      entry,
      universe,
      found => {
        const created = new CompactCase(found);
        const key = indexKey(created.place, created.found.family, created.found.color);
        let group = familyIndex.get(key);
        if (!group) {
          group = new Set();
          familyIndex.set(key, group);
        }
        group.add(created);
        return created;
      },
      refuseEntry,
    );

    const state = cases.get(event.item);
    if (event.kind === 'sealed' && state && state.seal === event.seal) {
      sealIndex.set(event.seal, state);
      state.sealedMinute = event.minute;
    }
    if (event.kind === 'receive' && state && placeBefore !== undefined && state.place !== placeBefore) {
      const oldKey = indexKey(placeBefore, state.found.family, state.found.color);
      familyIndex.get(oldKey)?.delete(state);
      const newKey = indexKey(state.place, state.found.family, state.found.color);
      let group = familyIndex.get(newKey);
      if (!group) {
        group = new Set();
        familyIndex.set(newKey, group);
      }
      group.add(state);
      const paired = handovers.get(event.dispatch);
      if (paired) {
        paired.receipt = { id: event.id, minute: event.minute };
        paired.receiptOrigin = location;
        if (pruneTerminal && pruned) {
          if (paired.from === config.counter || paired.to === config.counter) {
            pruned.arrivedTotals.arrived++;
          }
          if (paired.to === config.counter) {
            pruned.arrivedTotals.incoming++;
          }
          if (paired.from === config.counter) {
            pruned.arrivedTotals.outgoing++;
          }
          handovers.delete(event.dispatch);
        } else if (!pruneTerminal) {
          arrivedPairs.push({ from: paired.from, to: paired.to });
        }
      }
    }
    if (event.kind === 'dispatch' && state && state.transfer === event) {
      handovers.set(event.id, {
        dispatch: event.id,
        item: event.item,
        seal: event.seal,
        from: event.from,
        to: event.to,
        departedMinute: event.minute,
        deadline: event.until,
        state: 'traveling',
        receipt: null,
        dispatchOrigin: location,
        receiptOrigin: null,
        refusalIds: [],
      });
    }
    if (event.kind === 'collect' && state && state.collected === event) {
      state.collectLocation = location;
      // Matching is finished; the mark strings are only needed for the match
      // evaluation itself, so release them to keep the retained state compact.
      state.found = { ...state.found, marks: [] };
      // The request slip will never be needed again (duplicate pickups are
      // rejected by the already-collected guard).
      universe.requests.delete(event.request);
      if (pruneTerminal && pruned) {
        // Record terminal tallies, then drop the full custody state. A small
        // id set preserves exact refusal semantics for any later event.
        const counter = state.collected.counter;
        pruned.collectedByCounter[counter] = (pruned.collectedByCounter[counter] ?? 0) + 1;
        pruned.collectedRequestByItem.set(state.id, state.collected.request);
        collectedIds.add(event.item);
        const familyKey = indexKey(state.place, state.found.family, state.found.color);
        const familyGroup = familyIndex.get(familyKey);
        if (familyGroup) {
          familyGroup.delete(state);
          if (familyGroup.size === 0) {
            familyIndex.delete(familyKey);
          }
        }
        if (state.seal) {
          sealIndex.delete(state.seal);
        }
        cases.delete(event.item);
      }
    }
  }

  return { universe, refusals, handovers, arrivedPairs, pruned };
}

interface IntakeReconciliation {
  issues: Issue[];
  blocked: Set<string>;
  repeatedEvents: number;
  groupTotals: EventGroupTotals;
}

type EventGroupTotals = { repeated: number; conflictIds: string[]; maxGroupSize: number };

function activeDigests(store: DayStore): { digests: string[]; exactRetries: number } {
  const sources = store.listSources().filter(source => source.enabled && source.latestDigest !== null);
  const occurrences = new Map<string, number>();
  for (const source of sources) {
    const digest = source.latestDigest!;
    occurrences.set(digest, (occurrences.get(digest) ?? 0) + 1);
  }
  const digests = [...occurrences.keys()].sort();
  const exactRetries = [...occurrences.values()].reduce((sum, count) => sum + (count - 1), 0);
  return { digests, exactRetries };
}

function reconcileIntake(store: DayStore, active: string[], prefetchedTotals?: EventGroupTotals): IntakeReconciliation {
  const activeSet = new Set(active);
  const packets = store.listPackets().filter(packet => activeSet.has(packet.digest));
  const issues: Issue[] = [];
  const blocked = new Set<string>();

  // Whole-packet inspection failures, in digest order (parsePackets order).
  for (const packet of packets.filter(packet => !packet.parseOk).sort((a, b) => a.digest < b.digest ? -1 : 1)) {
    issues.push({
      reason: 'invalid-packet',
      packetDigest: packet.digest,
      at: packet.faultOffset ?? 0,
      detail: packet.faultMessage ?? 'packet failed inspection',
    });
  }

  // Reuse of one counter/packet number with different bytes blocks every
  // version of that booklet, exactly like assemble().
  const nameGroups = new Map<string, typeof packets>();
  for (const packet of packets.filter(packet => packet.parseOk)) {
    const key = `${packet.counter}/${packet.packet}`;
    const group = nameGroups.get(key);
    if (group) {
      group.push(packet);
    } else {
      nameGroups.set(key, [packet]);
    }
  }
  const conflictGroups: { key: string; group: typeof packets }[] = [];
  for (const [key, group] of nameGroups) {
    if (group.length > 1) {
      conflictGroups.push({ key, group: group.sort((a, b) => a.digest < b.digest ? -1 : 1) });
      for (const packet of group) {
        blocked.add(packet.digest);
      }
    }
  }
  conflictGroups.sort((a, b) => {
    const left = a.group[0]!.digest;
    const right = b.group[0]!.digest;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  for (const { group } of conflictGroups) {
    for (const packet of group) {
      issues.push({
        reason: 'packet-reused',
        packetDigest: packet.digest,
        packet: packet.packet,
        counter: packet.counter,
        detail: 'one counter reused a packet number for different bytes',
      });
    }
  }

  // Per-record local findings from packets that survived the name check.
  const localRows = store.listIssueRows()
    .filter(row => row.scope === 'local' && row.packet_digest && activeSet.has(row.packet_digest) && !blocked.has(row.packet_digest))
    .sort((a, b) => {
      const left = a.packet_digest ?? '';
      const right = b.packet_digest ?? '';
      if (left !== right) {
        return left < right ? -1 : 1;
      }
      if ((a.ordinal ?? -1) !== (b.ordinal ?? -1)) {
        return (a.ordinal ?? -1) - (b.ordinal ?? -1);
      }
      return a.id - b.id;
    });
  for (const row of localRows) {
    if (row.reason === 'record-damaged') {
      const issue: Issue = {
        reason: 'record-damaged',
        packetDigest: row.packet_digest!,
        detail: row.detail,
      };
      if (row.packet) {
        issue.packet = row.packet;
      }
      if (row.counter) {
        issue.counter = row.counter;
      }
      if (row.ordinal !== null) {
        issue.ordinal = row.ordinal;
      }
      if (row.at_offset !== null) {
        issue.at = row.at_offset;
      }
      issues.push(issue);
    } else if (row.reason === 'wrong-counter') {
      const issue: Issue = {
        reason: 'wrong-counter',
        packetDigest: row.packet_digest!,
        detail: row.detail,
      };
      if (row.packet) {
        issue.packet = row.packet;
      }
      if (row.counter) {
        issue.counter = row.counter;
      }
      if (row.ordinal !== null) {
        issue.ordinal = row.ordinal;
      }
      if (row.at_offset !== null) {
        issue.at = row.at_offset;
      }
      if (row.event) {
        issue.event = row.event;
      }
      if (row.item) {
        issue.item = row.item;
      }
      issues.push(issue);
    }
  }

  const filters = { active, blocked: [...blocked] };
  const groupTotals: EventGroupTotals = prefetchedTotals ?? queryEventGroupTotals(store, filters);
  const repeatedEvents = groupTotals.repeated;
  const eventConflictIds = new Set<string>(groupTotals.conflictIds);

  // Event-number reuse with conflicting record bytes.
  if (eventConflictIds.size > 0) {
    const rows = queryEventConflictRows(store, filters, eventConflictIds);
    const groups = new Map<string, CursorRow[]>();
    for (const row of rows) {
      const id = String(row.event_id);
      const group = groups.get(id);
      if (group) {
        group.push(row);
      } else {
        groups.set(id, [row]);
      }
    }
    const orderedIds = [...groups.keys()].sort((left, right) => {
      const a = groups.get(left)![0]!;
      const b = groups.get(right)![0]!;
      const ka = `${String(a.packet_digest)}:${Number(a.ordinal)}`;
      const kb = `${String(b.packet_digest)}:${Number(b.ordinal)}`;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    for (const id of orderedIds) {
      for (const row of groups.get(id)!) {
        issues.push({
          reason: 'event-reused',
          packetDigest: String(row.packet_digest),
          packet: String(row.p_packet),
          counter: String(row.p_counter),
          ordinal: Number(row.ordinal),
          at: Number(row.byte_offset),
          event: id,
          item: String(row.item),
          detail: 'identical event number has conflicting record bytes',
        });
      }
    }
  }

  // Same item + same minute with more than one surviving event is an order
  // conflict; every member is quarantined.
  const timeConflictRows = groupTotals.maxGroupSize <= 1
    ? queryTimeConflictRowsUnique(store, filters)
    : queryTimeConflictRows(store, filters);
  if (timeConflictRows.length > 0) {
    const groups = new Map<string, CursorRow[]>();
    for (const row of timeConflictRows) {
      const key = `${String(row.item)}\u0000${Number(row.minute)}`;
      const group = groups.get(key);
      if (group) {
        group.push(row);
      } else {
        groups.set(key, [row]);
      }
    }
    const orderedKeys = [...groups.keys()].sort((left, right) => {
      const a = groups.get(left)![0]!;
      const b = groups.get(right)![0]!;
      const ka = `${String(a.packet_digest)}:${Number(a.ordinal)}`;
      const kb = `${String(b.packet_digest)}:${Number(b.ordinal)}`;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    for (const key of orderedKeys) {
      for (const row of groups.get(key)!) {
        issues.push({
          reason: 'time-conflict',
          packetDigest: String(row.packet_digest),
          packet: String(row.p_packet),
          counter: String(row.p_counter),
          ordinal: Number(row.ordinal),
          at: Number(row.byte_offset),
          event: String(row.event_id),
          item: String(row.item),
          detail: 'events for this item lack a unique order at the same minute',
        });
      }
    }
  }

  return { issues, blocked, repeatedEvents, groupTotals };
}

interface ReconcileFilters {
  active: string[];
  blocked: string[];
}

function acceptedWhere(filters: ReconcileFilters): { clause: string; params: string[] } {
  const activeClause = filters.active.length > 0 ? `r.packet_digest IN (${placeholders(filters.active.length)})` : '1=0';
  const blockedClause = filters.blocked.length > 0 ? `r.packet_digest NOT IN (${placeholders(filters.blocked.length)})` : '1=1';
  return { clause: `WHERE ${activeClause} AND p.parse_ok = 1 AND r.issuer_ok = 1 AND ${blockedClause}`, params: [...filters.active, ...filters.blocked] };
}

function queryEventGroupTotals(store: DayStore, filters: ReconcileFilters): { repeated: number; conflictIds: string[]; maxGroupSize: number } {
  const where = acceptedWhere(filters);
  const totals = store.db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN dc = 1 THEN c - 1 ELSE 0 END), 0) AS repeated,
              COALESCE(SUM(CASE WHEN dc > 1 THEN 1 ELSE 0 END), 0) AS conflictGroups,
              COALESCE(MAX(c), 0) AS maxGroupSize
       FROM (
         SELECT r.event_id AS event_id, COUNT(*) AS c, COUNT(DISTINCT r.event_digest) AS dc
         FROM records r JOIN packets p ON p.digest = r.packet_digest ${where.clause}
         GROUP BY r.event_id
       )`,
    )
    .get(...where.params) as { repeated: number | bigint; conflictGroups: number | bigint; maxGroupSize: number | bigint };
  const conflictIds: string[] = [];
  if (Number(totals.conflictGroups) > 0) {
    const rows = store.db
      .prepare(
        `SELECT r.event_id AS event_id
         FROM records r JOIN packets p ON p.digest = r.packet_digest ${where.clause}
         GROUP BY r.event_id HAVING COUNT(DISTINCT r.event_digest) > 1`,
      )
      .all(...where.params) as CursorRow[];
    for (const row of rows) {
      conflictIds.push(String(row.event_id));
    }
  }
  return { repeated: Number(totals.repeated), conflictIds, maxGroupSize: Number(totals.maxGroupSize) };
}

/** True when every accepted event id occurs exactly once (no dedup window needed). */
function eventIdsAreUnique(store: DayStore, filters: ReconcileFilters): boolean {
  return queryEventGroupTotals(store, filters).maxGroupSize <= 1;
}

function queryEventConflictRows(store: DayStore, filters: ReconcileFilters, conflictIds: Set<string>): CursorRow[] {
  const where = acceptedWhere(filters);
  const ids = [...conflictIds];
  const sql = `SELECT r.*, p.counter AS p_counter, p.packet AS p_packet
    FROM records r JOIN packets p ON p.digest = r.packet_digest ${where.clause}
    AND r.event_id IN (${placeholders(ids.length)})
    ORDER BY r.packet_digest ASC, r.ordinal ASC`;
  return store.db.prepare(sql).all(...where.params, ...ids) as unknown as CursorRow[];
}

function queryTimeConflictRows(store: DayStore, filters: ReconcileFilters): CursorRow[] {
  // Query the members of item/minute conflict groups directly with the same
  // survivor rules as the admitted stream (the stream itself excludes them).
  const direct = `
    WITH accepted AS (
      SELECT r.packet_digest, r.ordinal, r.byte_offset, r.event_id, r.item, r.minute, r.kind,
             r.event_digest, r.event_blob, p.counter AS p_counter, p.packet AS p_packet
      FROM records r JOIN packets p ON p.digest = r.packet_digest
      WHERE r.packet_digest IN (${placeholders(filters.active.length)})
        AND p.parse_ok = 1 AND r.issuer_ok = 1
        ${filters.blocked.length > 0 ? `AND r.packet_digest NOT IN (${placeholders(filters.blocked.length)})` : ''}
    ),
    ev_groups AS (SELECT event_id, COUNT(DISTINCT event_digest) AS dc FROM accepted GROUP BY event_id),
    ev_survive AS (
      SELECT packet_digest, ordinal, byte_offset, event_id, item, minute, event_digest, p_counter, p_packet
      FROM (
        SELECT a.*, ROW_NUMBER() OVER (PARTITION BY event_id ORDER BY packet_digest, ordinal) AS rn
        FROM accepted a
        WHERE a.event_id NOT IN (SELECT event_id FROM ev_groups WHERE dc > 1)
      ) WHERE rn = 1
    ),
    im_conflict AS (SELECT item, minute FROM ev_survive GROUP BY item, minute HAVING COUNT(*) > 1)
    SELECT s.* FROM ev_survive s JOIN im_conflict c ON c.item = s.item AND c.minute = s.minute
    ORDER BY s.item, s.minute, s.event_id`;
  const params = [...filters.active, ...filters.blocked];
  return store.db.prepare(direct).all(...params) as unknown as CursorRow[];
}

/** Time-conflict members when every event id is unique (no survivor window). */
function queryTimeConflictRowsUnique(store: DayStore, filters: ReconcileFilters): CursorRow[] {
  const where = acceptedWhere(filters);
  const sql = `
    WITH accepted AS (
      SELECT r.packet_digest, r.ordinal, r.byte_offset, r.event_id, r.item, r.minute, r.kind,
             r.event_digest, r.event_blob, p.counter AS p_counter, p.packet AS p_packet
      FROM records r JOIN packets p ON p.digest = r.packet_digest ${where.clause}
    ),
    im_conflict AS (SELECT item, minute FROM accepted GROUP BY item, minute HAVING COUNT(*) > 1)
    SELECT a.packet_digest, a.ordinal, a.byte_offset, a.event_id, a.item, a.minute, a.kind,
           a.event_digest, a.event_blob, a.p_counter, a.p_packet
    FROM accepted a JOIN im_conflict c ON c.item = a.item AND c.minute = a.minute
    ORDER BY a.item, a.minute, a.event_id`;
  return store.db.prepare(sql).all(...where.params) as unknown as CursorRow[];
}

function windowForHandover(row: HandoverRow, reviewMinute: number): WaitingWindow {
  return {
    type: 'transfer-receipt',
    ref: row.dispatch,
    startMinute: row.departedMinute,
    deadlineMinute: row.deadline,
    reviewMinute,
    state: reviewMinute > row.deadline ? 'expired' : 'open',
    minutesRemaining: Math.max(0, row.deadline - reviewMinute),
  };
}

function classifyCase(
  state: CompactCase,
  minute: number,
  policy: Policy,
  matchFor: (requestId: string) => MatchReport | undefined,
  requestsByCounter: Map<string, { id: string; counter: string }[]>,
): { pickup: DayCaseView['pickup']; waiting: WaitingRow | null } {
  const status = phase(state, minute);
  if (status === 'collected') {
    return { pickup: 'closed', waiting: null };
  }
  if (status === 'unsealed') {
    return {
      pickup: 'unsealed',
      waiting: {
        item: state.id, counter: state.place, kind: 'found-only',
        detail: 'found record has no seal registration yet', minute: state.found.minute, window: null,
      },
    };
  }
  if (status === 'dispatched' || status === 'overdue') {
    const transfer = state.transfer!;
    const overdue = minute > transfer.until;
    return {
      pickup: 'transit',
      waiting: {
        item: state.id,
        counter: state.place,
        kind: overdue ? 'receipt-overdue' : 'receipt-due',
        detail: overdue
          ? `receipt for dispatch ${transfer.id} is past deadline ${transfer.until}`
          : `awaiting receipt at ${transfer.to} for dispatch ${transfer.id}`,
        minute: transfer.minute,
        window: {
          type: 'transfer-receipt', ref: transfer.id, startMinute: transfer.minute, deadlineMinute: transfer.until,
          reviewMinute: minute, state: overdue ? 'expired' : 'open', minutesRemaining: Math.max(0, transfer.until - minute),
        },
      },
    };
  }
  if (state.lastCount?.sight === 'absent') {
    return {
      pickup: 'absent',
      waiting: {
        item: state.id, counter: state.place, kind: 'count-absent',
        detail: `count ${state.lastCount.id} at minute ${state.lastCount.minute} reports the seal absent; a seen recount is required`,
        minute: state.lastCount.minute,
        window: {
          type: 'count', ref: state.lastCount.id, startMinute: state.lastCount.minute,
          deadlineMinute: state.lastCount.minute + policy.countMinutes, reviewMinute: minute,
          state: minute > state.lastCount.minute + policy.countMinutes ? 'expired' : 'open',
          minutesRemaining: Math.max(0, state.lastCount.minute + policy.countMinutes - minute),
        },
      },
    };
  }
  const countAge = state.lastCount ? minute - state.lastCount.minute : null;
  const freshCount = countAge !== null && countAge <= policy.countMinutes;
  const related = (requestsByCounter.get(state.place) ?? [])
    .map(request => matchFor(request.id))
    .filter((report): report is MatchReport => !!report && report.candidates.some(candidate => candidate.item === state.id));
  const ready = related.some(report => report.result === 'ready');
  const ambiguous = related.some(report => report.result === 'ambiguous');

  if (!state.lastCount) {
    return {
      pickup: 'no-count',
      waiting: {
        item: state.id, counter: state.place, kind: 'count-needed',
        detail: 'sealed item has no stock count at the holding counter',
        minute: state.sealedMinute ?? state.found.minute,
        window: {
          type: 'count', ref: state.seal ?? state.id, startMinute: state.sealedMinute ?? state.found.minute,
          deadlineMinute: null, reviewMinute: minute, state: 'open', minutesRemaining: null,
        },
      },
    };
  }
  if (!freshCount) {
    return {
      pickup: 'no-count',
      waiting: {
        item: state.id, counter: state.place, kind: 'count-needed',
        detail: `latest seen count is ${countAge} minutes old (limit ${policy.countMinutes})`,
        minute: state.lastCount.minute,
        window: {
          type: 'count', ref: state.lastCount.id, startMinute: state.lastCount.minute,
          deadlineMinute: state.lastCount.minute + policy.countMinutes, reviewMinute: minute,
          state: 'expired', minutesRemaining: null,
        },
      },
    };
  }
  if (ready) {
    return {
      pickup: 'ready',
      waiting: {
        item: state.id, counter: state.place, kind: 'claim',
        detail: 'a single eligible request is ready; the collect original is still missing',
        minute, window: null,
      },
    };
  }
  return {
    pickup: ambiguous ? 'ambiguous' : 'unclaimed',
    waiting: {
      item: state.id, counter: state.place, kind: 'claim',
      detail: ambiguous ? 'more than one eligible candidate; claim basis is ambiguous' : 'no eligible claim request at the current minute',
      minute, window: null,
    },
  };
}

function diffBasis(previous: MatchReport, current: MatchReport): string {
  const reasons: string[] = [];
  if (previous.result !== current.result) {
    reasons.push(`match-result-changed:${previous.result}->${current.result}`);
  }
  const prevById = new Map(previous.candidates.map(candidate => [candidate.item, candidate]));
  const curById = new Map(current.candidates.map(candidate => [candidate.item, candidate]));
  for (const [item, currentCandidate] of curById) {
    const previousCandidate = prevById.get(item);
    if (!previousCandidate) {
      reasons.push(`new-candidate:${item}`);
    } else if (previousCandidate.hold !== currentCandidate.hold || previousCandidate.qualifies !== currentCandidate.qualifies) {
      reasons.push(`basis-changed:${item}:${previousCandidate.hold}/${previousCandidate.qualifies}->${currentCandidate.hold}/${currentCandidate.qualifies}`);
    }
  }
  for (const item of prevById.keys()) {
    if (!curById.has(item)) {
      reasons.push(`candidate-removed:${item}`);
    }
  }
  return reasons.join(';') || 'basis-proof-changed';
}

export interface BuildReportOptions {
  /** When true, attach process memory measurements (CLI runs). */
  withMemory?: boolean;
}

export function buildDayReport(store: DayStore, config: DayConfig, options: BuildReportOptions = {}): DayReport {
  const memDebug = process.env.DAY_MEM_DEBUG === '1';
  const memMark = (label: string): void => {
    if (!memDebug) {
      return;
    }
    (globalThis as unknown as { gc?: () => void }).gc?.();
    const usage = process.memoryUsage();
    console.error(`[mem] ${label}: heapUsed=${(usage.heapUsed / 1048576).toFixed(1)}MB rss=${(usage.rss / 1048576).toFixed(1)}MB ext=${(usage.external / 1048576).toFixed(1)}MB`);
  };
  memMark('start');
  const sources = store.listSources();
  const enabledSources = sources.filter(source => source.enabled);
  const { digests: active, exactRetries } = activeDigests(store);
  const reconciliation = reconcileIntake(store, active);
  const { issues, blocked, repeatedEvents } = reconciliation;
  memMark('after reconcile');

  const minute = config.minute;
  const main = reduceStream(store, config, active, blocked, minute);
  const { universe, refusals, handovers } = main;
  memMark('after reduce');

  const matchCache = new Map<string, MatchReport>();
  const matchFor = (requestId: string): MatchReport | undefined => {
    const request = universe.requests.get(requestId);
    if (!request) {
      return undefined;
    }
    const cached = matchCache.get(requestId);
    if (cached) {
      return cached;
    }
    const report = reportMatch(universe, request, minute);
    matchCache.set(requestId, report);
    return report;
  };
  const requestsByCounter = new Map<string, { id: string; counter: string }[]>();
  for (const request of universe.requests.values()) {
    const group = requestsByCounter.get(request.counter);
    if (group) {
      group.push({ id: request.id, counter: request.counter });
    } else {
      requestsByCounter.set(request.counter, [{ id: request.id, counter: request.counter }]);
    }
  }

  const views: DayCaseView[] = [];
  const waitingRows: WaitingRow[] = [];
  const windows: WaitingWindow[] = [];
  const inventory: Record<string, InventoryRow> = Object.create(null) as Record<string, InventoryRow>;
  const signoffs: DayReport['signoffs'] = [];
  const collectedByItem = new Map<string, string>();

  for (const state of [...universe.cases.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const status = phase(state, minute);
    const classification = classifyCase(state, minute, config.policy, matchFor, requestsByCounter);
    const row: DayCaseView = {
      item: state.id,
      phase: status,
      counter: state.place,
      seal: state.seal,
      family: state.found.family,
      color: state.found.color,
      foundMinute: state.found.minute,
      collectionEvent: state.collected?.id ?? null,
      collectionMinute: state.collected?.minute ?? null,
      receiving: state.transfer ? { counter: state.transfer.to, latestMinute: state.transfer.until } : null,
      lastCount: state.lastCount ? { minute: state.lastCount.minute, sight: state.lastCount.sight } : null,
      pickup: classification.pickup,
      waiting: classification.waiting,
    };
    views.push(row);
    if (classification.waiting) {
      waitingRows.push(classification.waiting);
      if (classification.waiting.window) {
        windows.push(classification.waiting.window);
      }
    }
    const inventoryRow = (inventory[state.place] ??= { held: 0, unsealed: 0, inTransit: 0, overdue: 0, absent: 0, collected: 0 });
    switch (status) {
      case 'collected':
        inventoryRow.collected++;
        if (state.collected && state.collectLocation) {
          collectedByItem.set(state.id, state.collected.request);
          signoffs.push({
            item: state.id,
            request: state.collected.request,
            collectionEvent: state.collected.id,
            minute: state.collected.minute,
            counter: state.collected.counter,
            seal: state.collected.seal,
            origin: state.collectLocation,
          });
        }
        break;
      case 'unsealed':
        inventoryRow.unsealed++;
        break;
      case 'held':
        inventoryRow.held++;
        if (state.lastCount?.sight === 'absent') {
          inventoryRow.absent++;
        }
        break;
      case 'dispatched':
        inventoryRow.inTransit++;
        break;
      case 'overdue':
        inventoryRow.overdue++;
        break;
    }
  }
  signoffs.sort((a, b) => a.minute - b.minute || (a.item < b.item ? -1 : a.item > b.item ? 1 : 0));
  memMark('after case views');

  const handoverRows: HandoverRow[] = [...handovers.values()]
    .filter(row => row.from === config.counter || row.to === config.counter)
    .map(row => ({
      ...row,
      state: (row.receipt ? 'arrived' : minute > row.deadline ? 'overdue' : 'traveling') as HandoverState,
    }))
    .sort((a, b) => a.departedMinute - b.departedMinute || (a.dispatch < b.dispatch ? -1 : a.dispatch > b.dispatch ? 1 : 0));
  const handoverTotals = { arrived: 0, traveling: 0, overdue: 0, incoming: 0, outgoing: 0 };
  for (const row of handoverRows) {
    handoverTotals[row.state]++;
    if (row.from === config.counter) {
      handoverTotals.outgoing++;
    }
    if (row.to === config.counter) {
      handoverTotals.incoming++;
    }
    if (row.state !== 'arrived') {
      windows.push(windowForHandover(row, minute));
    }
  }
  // De-duplicate windows that were already attached to a waiting case.
  const seenWindows = new Set<string>();
  const uniqueWindows = windows.filter(window => {
    const key = `${window.type}:${window.ref}`;
    if (seenWindows.has(key)) {
      return false;
    }
    seenWindows.add(key);
    return true;
  });
  uniqueWindows.sort((a, b) => a.startMinute - b.startMinute || (a.ref < b.ref ? -1 : 1));
  memMark('after handovers');

  const blockedSources = enabledSources
    .filter(source => source.latestStatus === 'invalid' || source.latestStatus === 'unreadable')
    .map(source => {
      const last = source.attempts[0] ?? null;
      return {
        path: source.path,
        digest: source.latestDigest,
        size: source.latestSize,
        status: source.latestStatus ?? 'invalid',
        fault: last?.fault ?? null,
      };
    });

  const progress = store.dayProgress();
  const generation = canonicalFingerprint({
    counter: config.counter,
    day: config.day,
    minute: config.minute,
    policy: config.policy,
    roster: enabledSources
      .map(source => [source.path, source.latestDigest, source.latestSize] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
  });

  const decisions = reconcileDecisions(store, config, active, blocked, collectedByItem);
  memMark('after decisions');

  // The heavy custody universe is no longer needed; drop it before hashing and
  // serializing the report so the peak stays independent of record count.
  matchCache.clear();
  universe.cases.clear();
  universe.requests.clear();
  handovers.clear();
  memMark('after release');

  const partial = progress.sourcesPending > 0;
  const core: Omit<DayReport, 'proof' | 'generatedAt' | 'memory'> = {
    format: 'DAYR1',
    counter: config.counter,
    day: config.day,
    minute,
    policy: config.policy,
    partial,
    generation,
    progress,
    packetDigests: active,
    exactRetries,
    repeatedEvents,
    intakeIssues: issues,
    refused: refusals,
    cases: views,
    inventory,
    handovers: handoverRows,
    handoverTotals,
    signoffs,
    waiting: waitingRows,
    windows: uniqueWindows,
    decisions,
    blockedSources,
  };
  const proof = canonicalFingerprint(core);
  memMark('after proof');
  const report: DayReport = {
    ...core,
    proof,
    generatedAt: new Date().toISOString(),
  };
  if (options.withMemory) {
    report.memory = {
      maxRssBytes: process.resourceUsage().maxRSS * 1024,
      rssBytes: process.memoryUsage().rss,
    };
  }
  return report;
}

function reconcileDecisions(
  store: DayStore,
  config: DayConfig,
  active: string[],
  blocked: Set<string>,
  collectedRequestByItem: Map<string, string>,
): DayReport['decisions'] {
  const rows = store.listDecisionRows();
  const views: DayReport['decisions'] = [];
  for (const row of rows) {
    let status = row.status as DayReport['decisions'][number]['status'];
    let reason = row.invalidation_reason;
    let currentProof: string | null = row.current_proof;

    if (row.status === 'tentative') {
      const asOf = reduceStream(store, config, active, blocked, row.minute);
      const request = asOf.universe.requests.get(row.request);
      if (!request) {
        status = 'invalidated';
        reason = 'request-absent';
        currentProof = null;
        store.updateDecision(row.id, status, reason, null);
      } else {
        const current = reportMatch(asOf.universe, request, row.minute);
        currentProof = current.proof;
        if (current.proof !== row.basis_proof) {
          const previous = parseSnapshot(row.snapshot_json);
          status = 'invalidated';
          reason = diffBasis(previous, current);
          store.updateDecision(row.id, status, reason, current.proof);
        } else {
          const collectedRequest = collectedRequestByItem.get(row.item);
          if (collectedRequest === row.request) {
            status = 'confirmed';
            reason = null;
            store.updateDecision(row.id, status, null, current.proof);
          }
        }
      }
    }

    views.push({
      id: row.id,
      kind: 'tentative-signoff',
      item: row.item,
      request: row.request,
      minute: row.minute,
      generation: row.generation,
      basisProof: row.basis_proof,
      currentProof,
      status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      invalidationReason: reason,
      detail: row.detail,
    });
  }
  return views;
}

function parseSnapshot(json: string): MatchReport {
  try {
    return JSON.parse(json) as MatchReport;
  } catch {
    return { request: '', minute: 0, result: 'no-match', candidates: [], item: null, proof: '' };
  }
}

const SUMMARY_LIST_LIMIT = 200;

export interface CompactSummary {
  format: 'DAYR2';
  counter: string;
  day: string;
  minute: number;
  policy: Policy;
  partial: boolean;
  generation: string;
  proof: string;
  generatedAt: string;
  progress: DayReport['progress'];
  packetCount: number;
  exactRetries: number;
  repeatedEvents: number;
  issueCounts: Record<string, number>;
  issuesTotal: number;
  issues: Issue[];
  refusedCount: number;
  refused: Refusal[];
  caseCount: number;
  inventory: Record<string, InventoryRow>;
  inventoryTotals: InventoryRow;
  settlement: {
    signoffs: number;
    handovers: DayReport['handoverTotals'];
    handoverRows: HandoverRow[];
    waitingCount: number;
    waiting: WaitingRow[];
    waitingTruncated: boolean;
    windowCount: number;
    blockedSourceCount: number;
    blockedSources: DayReport['blockedSources'];
    decisions: Record<string, number>;
  };
  decisions: DayReport['decisions'];
  blockedSources: DayReport['blockedSources'];
  memory?: DayReport['memory'];
}

/**
 * Scale path for the CLI/acceptance: runs the identical streaming reducer and
 * rule functions, but retains only aggregates and the bounded exception lists
 * (pending handovers, waiting rows, blocked sources, decisions). The full
 * per-item graph remains available through {@link buildDayReport} (`--full`)
 * and the underlying record store.
 */
export function buildCompactSummary(store: DayStore, config: DayConfig, options: BuildReportOptions = {}): CompactSummary {
  const memDebug = process.env.DAY_MEM_DEBUG === '1';
  const memMark = (label: string): void => {
    if (!memDebug) {
      return;
    }
    (globalThis as unknown as { gc?: () => void }).gc?.();
    const usage = process.memoryUsage();
    let hwm = '';
    try {
      const status = readFileSync('/proc/self/status', 'utf8');
      const match = /^VmHWM:\s+(\d+)\s+kB/m.exec(status);
      if (match) {
        hwm = ` hwm=${(Number(match[1]) / 1024).toFixed(1)}MB`;
      }
    } catch {
      // non-Linux
    }
    console.error(`[compact-mem] ${label}: heapUsed=${(usage.heapUsed / 1048576).toFixed(1)}MB heapTotal=${(usage.heapTotal / 1048576).toFixed(1)}MB rss=${(usage.rss / 1048576).toFixed(1)}MB${hwm}`);
  };
  memMark('start');
  const sources = store.listSources();
  const enabledSources = sources.filter(source => source.enabled);
  const { digests: active, exactRetries } = activeDigests(store);
  const reconciliation = reconcileIntake(store, active);
  const { issues, blocked, repeatedEvents, groupTotals } = reconciliation;
  memMark('after reconcile');
  const minute = config.minute;

  const main = reduceStream(store, config, active, blocked, minute, {
    pruneTerminal: true,
    uniqueFast: groupTotals.maxGroupSize <= 1,
  });
  const { universe, refusals, handovers, pruned } = main;
  if (!pruned) {
    throw new Error('compact reduction must produce pruned tallies');
  }
  memMark('after reduce');

  const matchCache = new Map<string, MatchReport>();
  const matchFor = (requestId: string): MatchReport | undefined => {
    const request = universe.requests.get(requestId);
    if (!request) {
      return undefined;
    }
    const cached = matchCache.get(requestId);
    if (cached) {
      return cached;
    }
    const report = reportMatch(universe, request, minute);
    matchCache.set(requestId, report);
    return report;
  };
  const requestsByCounter = new Map<string, { id: string; counter: string }[]>();
  for (const request of universe.requests.values()) {
    const group = requestsByCounter.get(request.counter);
    if (group) {
      group.push({ id: request.id, counter: request.counter });
    } else {
      requestsByCounter.set(request.counter, [{ id: request.id, counter: request.counter }]);
    }
  }

  const inventory: Record<string, InventoryRow> = Object.create(null) as Record<string, InventoryRow>;
  const inventoryTotals: InventoryRow = { held: 0, unsealed: 0, inTransit: 0, overdue: 0, absent: 0, collected: 0 };
  const waitingRows: WaitingRow[] = [];
  const windows: WaitingWindow[] = [];
  const collectedByItem = pruned.collectedRequestByItem;
  // Terminal collected outcomes were pruned out of the case map; seed their
  // tallies before aggregating the still-open cases.
  const signoffCount = Object.values(pruned.collectedByCounter).reduce((sum, count) => sum + count, 0);
  for (const [counter, count] of Object.entries(pruned.collectedByCounter)) {
    const row = inventory[counter] ??= { held: 0, unsealed: 0, inTransit: 0, overdue: 0, absent: 0, collected: 0 };
    row.collected += count;
    inventoryTotals.collected += count;
  }
  const sortedCases = [...universe.cases.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const caseCount = signoffCount + sortedCases.length;
  memMark('after case aggregate');

  for (const state of sortedCases) {
    const status = phase(state, minute);
    const classification = classifyCase(state, minute, config.policy, matchFor, requestsByCounter);
    const row = inventory[state.place] ??= { held: 0, unsealed: 0, inTransit: 0, overdue: 0, absent: 0, collected: 0 };
    switch (status) {
      case 'collected':
        row.collected++;
        inventoryTotals.collected++;
        break;
      case 'unsealed':
        row.unsealed++;
        inventoryTotals.unsealed++;
        break;
      case 'held':
        row.held++;
        inventoryTotals.held++;
        if (state.lastCount?.sight === 'absent') {
          row.absent++;
          inventoryTotals.absent++;
        }
        break;
      case 'dispatched':
        row.inTransit++;
        inventoryTotals.inTransit++;
        break;
      case 'overdue':
        row.overdue++;
        inventoryTotals.overdue++;
        break;
    }
    if (classification.waiting) {
      waitingRows.push(classification.waiting);
      if (classification.waiting.window) {
        windows.push(classification.waiting.window);
      }
    }
  }

  const handoverRows: HandoverRow[] = [...handovers.values()]
    .filter(row => row.from === config.counter || row.to === config.counter)
    .map(row => ({
      ...row,
      state: (row.receipt ? 'arrived' : minute > row.deadline ? 'overdue' : 'traveling') as HandoverState,
    }))
    .sort((a, b) => a.departedMinute - b.departedMinute || (a.dispatch < b.dispatch ? -1 : a.dispatch > b.dispatch ? 1 : 0));
  const handoverTotals: DayReport['handoverTotals'] = {
    arrived: pruned.arrivedTotals.arrived,
    traveling: 0,
    overdue: 0,
    incoming: pruned.arrivedTotals.incoming,
    outgoing: pruned.arrivedTotals.outgoing,
  };
  const pendingHandovers: HandoverRow[] = [];
  for (const row of handoverRows) {
    handoverTotals[row.state]++;
    if (row.from === config.counter) {
      handoverTotals.outgoing++;
    }
    if (row.to === config.counter) {
      handoverTotals.incoming++;
    }
    if (row.state !== 'arrived') {
      pendingHandovers.push(row);
      windows.push(windowForHandover(row, minute));
    }
  }
  const seenWindows = new Set<string>();
  const uniqueWindows = windows.filter(window => {
    const key = `${window.type}:${window.ref}`;
    if (seenWindows.has(key)) {
      return false;
    }
    seenWindows.add(key);
    return true;
  });
  uniqueWindows.sort((a, b) => a.startMinute - b.startMinute || (a.ref < b.ref ? -1 : 1));

  const blockedSources = enabledSources
    .filter(source => source.latestStatus === 'invalid' || source.latestStatus === 'unreadable')
    .map(source => {
      const last = source.attempts[0] ?? null;
      return {
        path: source.path,
        digest: source.latestDigest,
        size: source.latestSize,
        status: source.latestStatus ?? 'invalid',
        fault: last?.fault ?? null,
      };
    });

  const progress = store.dayProgress();
  const generation = canonicalFingerprint({
    counter: config.counter,
    day: config.day,
    minute: config.minute,
    policy: config.policy,
    roster: enabledSources
      .map(source => [source.path, source.latestDigest, source.latestSize] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
  });

  const decisions = reconcileDecisions(store, config, active, blocked, collectedByItem);
  memMark('after decisions');
  const decisionCounts: Record<string, number> = { tentative: 0, confirmed: 0, invalidated: 0 };
  for (const decision of decisions) {
    decisionCounts[decision.status] = (decisionCounts[decision.status] ?? 0) + 1;
  }
  const issueCounts: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const issue of issues) {
    issueCounts[issue.reason] = (issueCounts[issue.reason] ?? 0) + 1;
  }

  const partial = progress.sourcesPending > 0;
  const waitingTruncated = waitingRows.length > SUMMARY_LIST_LIMIT;
  const waiting = waitingTruncated ? waitingRows.slice(0, SUMMARY_LIST_LIMIT) : waitingRows;

  // Release the heavy universe before hashing/serializing.
  matchCache.clear();
  universe.cases.clear();
  universe.requests.clear();
  handovers.clear();
  sortedCases.length = 0;

  const deterministicCore = {
    format: 'DAYR2' as const,
    counter: config.counter,
    day: config.day,
    minute,
    policy: config.policy,
    partial,
    generation,
    progress,
    packetCount: active.length,
    exactRetries,
    repeatedEvents,
    issueCounts,
    refusedCount: refusals.length,
    caseCount,
    inventory,
    inventoryTotals,
    signoffCount,
    handoverTotals,
    pendingHandovers: pendingHandovers,
    waitingCount: waitingRows.length,
    waiting,
    windowCount: uniqueWindows.length,
    blockedSources,
    decisions: decisions.map(({ id, item, request, minute: decisionMinute, generation: decisionGeneration, basisProof, currentProof, status, invalidationReason, detail }) => ({
      id, item, request, minute: decisionMinute, generation: decisionGeneration, basisProof, currentProof, status, invalidationReason, detail,
    })),
  };
  const proof = canonicalFingerprint(deterministicCore);
  memMark('after proof');

  const summary: CompactSummary = {
    format: 'DAYR2',
    counter: config.counter,
    day: config.day,
    minute,
    policy: config.policy,
    partial,
    generation,
    proof,
    generatedAt: new Date().toISOString(),
    progress,
    packetCount: active.length,
    exactRetries,
    repeatedEvents,
    issueCounts,
    issuesTotal: issues.length,
    issues,
    refusedCount: refusals.length,
    refused: refusals,
    caseCount,
    inventory,
    inventoryTotals,
    settlement: {
      signoffs: signoffCount,
      handovers: handoverTotals,
      handoverRows: pendingHandovers,
      waitingCount: waitingRows.length,
      waiting,
      waitingTruncated,
      windowCount: uniqueWindows.length,
      blockedSourceCount: blockedSources.length,
      blockedSources,
      decisions: decisionCounts,
    },
    decisions,
    blockedSources,
  };
  if (options.withMemory) {
    summary.memory = {
      maxRssBytes: process.resourceUsage().maxRSS * 1024,
      rssBytes: process.memoryUsage().rss,
    };
  }
  return summary;
}

/** Recomputes a request match as of an arbitrary review minute (used for tentative bases). */
export function evaluateRequestAt(
  store: DayStore,
  config: DayConfig,
  requestId: string,
  minute: number,
): MatchReport {
  const { digests: active } = activeDigests(store);
  const { blocked } = reconcileIntake(store, active);
  const reduced = reduceStream(store, config, active, blocked, minute);
  const request = reduced.universe.requests.get(requestId);
  if (!request) {
    throw new WireFault('value', `request is absent at minute ${minute}`, 0);
  }
  return reportMatch(reduced.universe, request, minute);
}
