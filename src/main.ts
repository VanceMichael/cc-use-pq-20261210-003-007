import { pathToFileURL } from 'node:url';
import { inspectDesk, matchAt, policyOf } from './custody/docket.js';
import { MAX_INTAKE_BYTES, MAX_PACKETS } from './custody/intake.js';
import { compareCounts, holdingReview } from './service/holds.js';
import { compareDiscovery, movementLedger } from './service/ledger.js';
import { boundedInput, jsonInput, writeOutput } from './storage/files.js';
import { openWitness, sealWitness } from './storage/witness.js';
import { identifier, integer, requireWire, WireFault } from './wire/bytes.js';
import { MAX_MINUTE } from './wire/event.js';
import { inspectRegister, MAX_REGISTER_BYTES, packRegister } from './wire/register.js';

const usage = [
  'pack COUNTER PACKET EVENTS_JSON OUTPUT',
  'inspect PACKET',
  'desk MINUTE POLICY PACKET…',
  'match MINUTE POLICY REQUEST PACKET…',
  'holding MINUTE POLICY COUNTER PACKET…',
  'counts EARLIER LATER POLICY COUNTER PACKET…',
  'witness MINUTE POLICY ITEM OUTPUT PACKET…',
  'verify WITNESS',
  'movements FROM THROUGH POLICY COUNTER PACKET…',
  'discovery MINUTE POLICY ITEM PACKET…',
  'day init STATE --counter C --day DAY --minute M [--policy FILE]',
  'day add STATE PATH…',
  'day ingest STATE [--max-batches N] [--retry-failed]',
  'day resume STATE [--full]',
  'day status STATE [--full]',
  'day report STATE [--full]',
  'day run STATE --counter C --day DAY --minute M [--policy FILE] PACKET_OR_DIR… [--full]',
  'day retry STATE [--path PATH]… [--all-failed]',
  'day quarantine STATE PATH | day include STATE PATH',
  'day propose STATE ITEM REQUEST [--minute M]',
  'day decisions STATE',
  'day issues STATE [--limit N]',
  'day cert STATE [CERT_OUTPUT]',
  'day verify-cert CERT [--state STATE] [--sources DIR]',
  'review --state STATE --counter C --day DAY --minute M [--policy FILE] PACKET_OR_DIR…',
];

function parseMinute(raw: string | undefined, label = 'minute'): number {
  requireWire(raw && /^[1-9][0-9]{0,9}$/.test(raw), 'value', `invalid ${label}`);
  return integer(Number(raw), label, 1, MAX_MINUTE);
}

function fields(args: string[], count: number, description: string): void {
  requireWire(args.length === count, 'schema', description);
}

async function inputs(paths: string[]) {
  requireWire(paths.length >= 1 && paths.length <= MAX_PACKETS, 'limit', 'order must include one to 32 packet files');
  const packets: Buffer[] = [];
  let remaining = MAX_INTAKE_BYTES;
  for (const path of paths) {
    const raw = await boundedInput(path, Math.min(remaining, MAX_REGISTER_BYTES));
    packets.push(raw);
    remaining -= raw.length;
  }
  return packets;
}

export async function execute(command: string | undefined, args: string[]): Promise<unknown> {
  if (!command || command === 'help' || command === '--help') {
    return { usage };
  }
  if (command === 'day') {
    const { executeDay } = await import('./review/cli.js');
    return executeDay(args);
  }
  if (command === 'review') {
    const { executeReviewAlias } = await import('./review/cli.js');
    return executeReviewAlias(args);
  }
  if (command === 'pack') {
    fields(args, 4, usage[0]!);
    const [counter, packet, input, output] = args as [string, string, string, string];
    const events = await jsonInput(input, MAX_REGISTER_BYTES * 2);
    requireWire(Array.isArray(events), 'schema', 'expected an array of events');
    const raw = packRegister(counter, packet, events);
    await writeOutput(output, raw);
    return { counter, packet, records: events.length, bytes: raw.length };
  }
  if (command === 'inspect') {
    fields(args, 1, usage[1]!);
    return inspectRegister(await boundedInput(args[0]!, MAX_REGISTER_BYTES));
  }
  if (command === 'verify') {
    fields(args, 1, usage[7]!);
    return openWitness(await boundedInput(args[0]!, MAX_INTAKE_BYTES + 2200));
  }
  requireWire(['desk', 'match', 'holding', 'counts', 'witness', 'movements', 'discovery'].includes(command), 'schema', 'unknown command');
  const minute = parseMinute(args[0]);
  const extra = command === 'counts' || command === 'movements' ? 1 : 0;
  const policyFile = args[1 + extra];
  requireWire(policyFile, 'schema', 'policy file is required');
  const policy = policyOf(await jsonInput(policyFile, 4096));
  if (command === 'desk') {
    return inspectDesk(await inputs(args.slice(2)), policy, minute);
  }
  if (command === 'counts') {
    const later = parseMinute(args[1], 'later minute');
    return compareCounts(await inputs(args.slice(4)), policy, minute, later, identifier(args[3], 'counter'));
  }
  if (command === 'movements') {
    return movementLedger(await inputs(args.slice(4)), policy, identifier(args[3], 'counter'), minute, parseMinute(args[1], 'review through minute'));
  }
  if (command === 'discovery') {
    return compareDiscovery(await inputs(args.slice(3)), policy, minute, identifier(args[2], 'item'));
  }
  if (command === 'match') {
    return matchAt(await inputs(args.slice(3)), policy, minute, identifier(args[2], 'request id'));
  }
  if (command === 'holding') {
    return holdingReview(await inputs(args.slice(3)), policy, minute, identifier(args[2], 'counter'));
  }
  const item = identifier(args[2], 'item');
  const output = args[3];
  requireWire(output, 'schema', 'witness output path is required');
  const witness = sealWitness(await inputs(args.slice(4)), { item, minute, policy });
  const result = openWitness(witness);
  await writeOutput(output, witness);
  return result;
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  try {
    const result = await execute(command, args);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return 0;
  } catch (error) {
    const problem = error instanceof WireFault
      ? { reason: error.kind, message: error.message, offset: error.offset }
      : { reason: 'input', message: error instanceof Error ? error.message : 'command failed' };
    process.stderr.write(JSON.stringify(problem) + '\n');
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
