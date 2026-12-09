import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DEFAULT_POLICY as policy } from '../src/custody/docket.js';
import { boundedInput, jsonInput, writeOutput } from '../src/storage/files.js';
import { openWitness, sealWitness } from '../src/storage/witness.js';
import { fingerprint, sum, WireFault } from '../src/wire/bytes.js';
import { beforePickup, dispatched, fullCase, packAt, pickup } from '../examples/fixtures.js';

const request = { item: 'pouch', minute: 34, policy };
const error = (kind: string) => (got: unknown): boolean => got instanceof WireFault && got.kind === kind;
const receipt = () => sealWitness(fullCase(), request);

function resigned(raw: Buffer): Buffer {
  const copy = Buffer.from(raw);
  sum(copy.subarray(0,-32)).copy(copy,copy.length-32);
  return copy;
}

function cli(...args: string[]) {
  return spawnSync(process.execPath, ['dist/src/main.js', ...args], { encoding: 'utf8' });
}

test('the witness holds entire originals, selected case, and custody fingerprints', () => {
  const inputs = fullCase();
  const packed = sealWitness(inputs, request);
  const result = openWitness(packed);
  assert.equal(result.verified, true);
  assert.equal(result.receipt.item, 'pouch');
  assert.equal(result.receipt.minute, 34);
  assert.equal(result.receipt.counter, 'gallery');
  assert.equal(result.receipt.seal, 'seal-f');
  assert.equal(result.receipt.pickup, 'take-pouch');
  assert.match(result.receipt.provenance, /^[0-9a-f]{64}$/);
  assert.match(result.receipt.inspection, /^[0-9a-f]{64}$/);
  assert.notEqual(result.receipt.provenance, result.receipt.inspection);
  assert.deepEqual(result.packetDigests, inputs.map(fingerprint));
  assert.deepEqual(sealWitness(inputs, request), packed);
});

test('the witness preserves refusal evidence from a separate damaged original', () => {
  const inputs = fullCase();
  const clean = openWitness(sealWitness(inputs, request));
  const damaged = packAt('foyer','damaged-extra',{ ...dispatched, id: 'false-dispatch' });
  damaged[damaged.length-1]! ^= 0x80;
  const withDamage = openWitness(sealWitness([...inputs,damaged], request));
  assert.equal(withDamage.receipt.pickup, clean.receipt.pickup);
  assert.equal(withDamage.receipt.provenance, clean.receipt.provenance);
  assert.notEqual(withDamage.receipt.inspection, clean.receipt.inspection);
  assert.equal(withDamage.packetDigests.length, 4);
  assert.equal(withDamage.packetDigests[3], fingerprint(damaged));
});

test('outer checksum detects suffix damage before trusting embedded lengths', () => {
  const raw = receipt();
  raw[raw.length - 1]! ^= 1;
  assert.throws(() => openWitness(raw), error('integrity'));
  assert.throws(() => openWitness(raw.subarray(0, 31)), error('truncated'));
  assert.throws(() => openWitness(Buffer.alloc(3 * 1024 * 1024)), error('limit'));
});

test('even a rebuilt outer checksum cannot authorize changed source bytes', () => {
  const inputs = fullCase();
  const witness = sealWitness(inputs, request);
  const location = witness.indexOf(inputs.at(-1)!);
  assert.ok(location > 0);
  witness[location + 4]! ^= 1;
  assert.throws(() => openWitness(resigned(witness)), ex => {
    assert.ok(ex instanceof WireFault);
    assert.equal(ex.offset, location);
    assert.equal(ex.message,'witness original fingerprint mismatch');
    return true;
  });
});

test('a witness rejects a declared pickup different from a verified replay', () => {
  const raw = receipt();
  const location = raw.indexOf('take-pouch');
  assert.ok(location > 0);
  raw[location] = 0x6d;
  assert.throws(() => openWitness(resigned(raw)), ex => {
    assert.ok(ex instanceof WireFault);
    assert.equal(ex.kind, 'integrity');
    assert.match(ex.message, /claim differs from replay/);
    return true;
  });
});

test('a witness refuses lengths beyond the original budget without advancing into the content', () => {
  const raw = receipt();
  const origin = raw.indexOf(fullCase()[0]!);
  const sizeOffset = origin - 36;
  assert.ok(sizeOffset > 0);
  raw.writeUInt32BE(0xffffffff, sizeOffset);
  assert.throws(() => openWitness(resigned(raw)), ex => {
    assert.ok(ex instanceof WireFault);
    assert.equal(ex.kind,'limit');
    assert.equal(ex.offset,sizeOffset);
    return true;
  });
});

test('pending and unknown pickups cannot acquire a witness', () => {
  assert.throws(() => sealWitness(beforePickup(), request), error('value'));
  assert.throws(() => sealWitness(fullCase(), { ...request, item: 'different' }), error('value'));
  assert.throws(() => sealWitness(fullCase(), { ...request, minute: 32 }), error('value'));
  const requested = pickup();
  const wrong = packAt('gallery','wrong',{ ...requested, report: 'f'.repeat(64) });
  assert.throws(() => sealWitness([...beforePickup(),wrong], request), error('value'));
  assert.equal(openWitness(receipt()).receipt.pickup, 'take-pouch');
});

test('file limits reject nonregular paths and do not follow symbolic links', async () => {
  const directory = await mkdtemp(join(tmpdir(),'counter-files-'));
  try {
    const ordinary = join(directory,'ordinary');
    const other = join(directory,'other');
    await writeFile(ordinary,Buffer.of(1,2,3,4));
    await symlink(ordinary,other);
    assert.deepEqual(await boundedInput(ordinary,4),Buffer.of(1,2,3,4));
    await assert.rejects(() => boundedInput(ordinary,3), error('limit'));
    await assert.rejects(() => boundedInput(directory,20), error('value'));
    await assert.rejects(() => boundedInput(other,20), error('value'));
    await assert.rejects(() => boundedInput(join(directory,'missing'),20), {code:'ENOENT'});
  } finally {
    await rm(directory,{recursive:true,force:true});
  }
});

test('atomic output replaces a symlink itself and retains its target', async () => {
  const directory = await mkdtemp(join(tmpdir(),'counter-writes-'));
  try {
    const real = join(directory,'original');
    const output = join(directory,'witness');
    await writeFile(real,'keep');
    await symlink(real,output);
    const raw = receipt();
    await writeOutput(output,raw);
    assert.deepEqual(await boundedInput(output,raw.length),raw);
    assert.equal((await readFile(real)).toString(),'keep');
    assert.deepEqual((await readdir(directory)).sort(),['original','witness']);
    await assert.rejects(() => writeOutput(directory,Buffer.of(0)));
    assert.deepEqual((await readdir(directory)).sort(),['original','witness']);
  } finally {
    await rm(directory,{recursive:true,force:true});
  }
});

test('invalid UTF-8 and malformed JSON cannot silently become accepted local inputs', async () => {
  const directory = await mkdtemp(join(tmpdir(),'counter-json-'));
  try {
    const named = join(directory,'desk.json');
    await writeFile(named,'{"requestMinutes":90}');
    assert.deepEqual(await jsonInput(named,100),{requestMinutes:90});
    await writeFile(named,Buffer.concat([Buffer.from('"'),Buffer.of(0xc0,0xaf),Buffer.from('"')]));
    await assert.rejects(() => jsonInput(named,100),TypeError);
    await writeFile(named,'{"requestMinutes":90');
    await assert.rejects(() => jsonInput(named,100),SyntaxError);
  } finally {
    await rm(directory,{recursive:true,force:true});
  }
});

test('CLI builds a completed witness, verifies it, and keeps a pre-existing output on a refusal', async () => {
  const directory = await mkdtemp(join(tmpdir(),'counter-cli-'));
  try {
    const current = join(directory,'policy.json');
    const target = join(directory,'final.wit');
    await writeFile(current,JSON.stringify(policy));
    const paths: string[] = [];
    for (const [i,bytes] of fullCase().entries()) {
      const path = join(directory,`packet-${i}.bin`);
      await writeFile(path,bytes);
      paths.push(path);
    }
    const result = cli('witness','34',current,'pouch',target,...paths);
    assert.equal(result.status,0,result.stderr);
    assert.equal(JSON.parse(result.stdout).receipt.pickup,'take-pouch');
    const integrity = cli('verify',target);
    assert.equal(integrity.status,0,integrity.stderr);
    assert.deepEqual(JSON.parse(integrity.stdout),JSON.parse(result.stdout));
    const original = await readFile(target);
    const refusal = cli('witness','30',current,'pouch',target,...paths);
    assert.equal(refusal.status,1);
    assert.match(refusal.stderr,/no accepted pickup/);
    assert.deepEqual(await readFile(target),original);
    assert.ok(!(await readdir(directory)).some(name => name.startsWith('.counter-')));
  } finally {
    await rm(directory,{recursive:true,force:true});
  }
});

test('CLI supplies a machine-readable diagnosis for a packet that ends early', async () => {
  const directory = await mkdtemp(join(tmpdir(),'counter-inspect-'));
  try {
    const partial = join(directory,'partial.bin');
    const raw = fullCase()[0]!;
    await writeFile(partial,raw.subarray(0,raw.length - 1));
    const result = cli('inspect',partial);
    assert.equal(result.status,1);
    assert.equal(result.stdout,'');
    const failure = JSON.parse(result.stderr);
    assert.equal(failure.reason,'truncated');
    assert.ok(failure.offset > 32);
    assert.ok(failure.offset < raw.length);
    const usage = cli('--help');
    assert.equal(usage.status,0);
    assert.ok(JSON.parse(usage.stdout).usage.some((value:string)=>value.startsWith('movements ')));
  } finally {
    await rm(directory,{recursive:true,force:true});
  }
});
