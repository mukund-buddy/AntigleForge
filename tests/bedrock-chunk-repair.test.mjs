/**
 * Automated test suite for Bedrock Chunk Repair + approved mcworld.js fixes.
 * Run: node --test tests/bedrock-chunk-repair.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const fflate = require('../tools/bedrock-world-editor/assets/js/vendor/fflate.min.js');
const NBT = require('../tools/bedrock-world-editor/assets/js/nbt.js');
const LDB = require('../tools/bedrock-chunk-repair/assets/js/leveldb-mcpe.js');
const CK = require('../tools/bedrock-chunk-repair/assets/js/chunk-keys.js');
const Core = require('../tools/bedrock-chunk-repair/assets/js/chunk-repair-worker.js');

// Wire self-hosted libs into the exact worker core module.
Core.initLibs({ fflate, NBT, LDB, CK });

// Expose globals for mcworld.js tests
globalThis.fflate = fflate;
globalThis.NBT = NBT;
require('../tools/bedrock-world-editor/assets/js/mcworld.js');
const MCW = globalThis.MCWorld;

const te = new TextEncoder();

function buildBlockNbt(name) {
  return NBT.serialize({
    type: NBT.T.COMPOUND,
    name: '',
    value: [
      { type: NBT.T.STRING, name: 'name', value: name },
      { type: NBT.T.INT, name: 'version', value: 18090528 }
    ]
  }, { littleEndian: true });
}

function buildSingleBlockSubChunk(blockName, version = 8) {
  const nbt = buildBlockNbt(blockName);
  const head = version === 9 ? new Uint8Array([9, 1, 4, 0]) : new Uint8Array([8, 1, 0]);
  return LDB.concatBytes([head, nbt]);
}

function buildPalettedSubChunk(blockNames, version = 8) {
  // 4-bit persistent palette (8 blocks/word, 512 words = 2048 bytes)
  const head = version === 9 ? new Uint8Array([9, 1, 4, (4 << 1)]) : new Uint8Array([8, 1, (4 << 1)]);
  const words = new Uint8Array(512 * 4);
  const palCount = new Uint8Array(4);
  new DataView(palCount.buffer).setInt32(0, blockNames.length, true);
  const palBytes = LDB.concatBytes(blockNames.map(buildBlockNbt));
  return LDB.concatBytes([head, words, palCount, palBytes]);
}

function buildBlockEntityNbt(id) {
  return NBT.serialize({
    type: NBT.T.COMPOUND,
    name: '',
    value: [{ type: NBT.T.STRING, name: 'id', value: id }]
  }, { littleEndian: true });
}

function buildActorNbt(identifier, customName = '') {
  const fields = [{ type: NBT.T.STRING, name: 'identifier', value: identifier }];
  if (customName) fields.push({ type: NBT.T.STRING, name: 'CustomName', value: customName });
  return NBT.serialize({ type: NBT.T.COMPOUND, name: '', value: fields }, { littleEndian: true });
}

function buildLevelDat({ name = 'Test World', spawn = [0, 64, 0], playerPos = [8, 64, 8], playerDim = 0 } = {}) {
  const T = NBT.T;
  const root = {
    type: T.COMPOUND,
    name: '',
    value: [
      { type: T.INT, name: 'StorageVersion', value: 10 },
      { type: T.STRING, name: 'LevelName', value: name },
      { type: T.INT, name: 'SpawnX', value: spawn[0] },
      { type: T.INT, name: 'SpawnY', value: spawn[1] },
      { type: T.INT, name: 'SpawnZ', value: spawn[2] },
      {
        type: T.LIST,
        name: 'lastOpenedWithVersion',
        value: { elemType: T.INT, items: [1, 21, 50, 0, 0].map((v) => ({ type: T.INT, value: v })) }
      },
      {
        type: T.COMPOUND,
        name: 'Player',
        value: [
          { type: T.INT, name: 'DimensionId', value: playerDim },
          {
            type: T.LIST,
            name: 'Pos',
            value: { elemType: T.FLOAT, items: playerPos.map((v) => ({ type: T.FLOAT, value: v })) }
          }
        ]
      }
    ]
  };
  const raw = NBT.serialize(root, { littleEndian: true });
  const gz = fflate.gzipSync(raw, { level: 6 });
  const out = new Uint8Array(8 + gz.length);
  const dv = new DataView(out.buffer);
  dv.setInt32(0, 10, true);
  dv.setInt32(4, raw.length, true);
  out.set(gz, 8);
  return out;
}

function buildSyntheticMcworld() {
  const uidBuilt = new Uint8Array([10, 0, 0, 0, 0, 0, 0, 1]);
  const uidBroken = new Uint8Array([11, 0, 0, 0, 0, 0, 0, 1]);
  const uidShared = new Uint8Array([12, 0, 0, 0, 0, 0, 0, 1]);
  const uidExplored = new Uint8Array([13, 0, 0, 0, 0, 0, 0, 1]);

  let seq = 1n;
  const entries = [];
  const add = (key, value) => entries.push({ key: LDB.makeInternalKey(key, seq++, 1), value });

  // Chunk (0,0) Overworld — BUILT (crafting_table + chest + named villager)
  add(CK.makeChunkKey(0, 0, 0, 0x2c), new Uint8Array([41]));
  add(CK.makeChunkKey(0, 0, 0, 0x2f, 4), buildPalettedSubChunk(['minecraft:stone', 'minecraft:crafting_table', 'minecraft:chest']));
  add(CK.makeChunkKey(0, 0, 0, 0x31), buildBlockEntityNbt('Chest'));
  add(CK.makeDigpKey(0, 0, 0), LDB.concatBytes([uidBuilt, uidShared]));

  // Chunk (1,0) Overworld — EXPLORED ONLY (natural stone/dirt/grass)
  add(CK.makeChunkKey(0, 1, 0, 0x2c), new Uint8Array([41]));
  add(CK.makeChunkKey(0, 1, 0, 0x2f, 4), buildPalettedSubChunk(['minecraft:stone', 'minecraft:dirt', 'minecraft:grass_block'], 9));
  add(CK.makeDigpKey(0, 1, 0), uidExplored);

  // Chunk (2,0) Overworld — UNCERTAIN (single planks block, no block entities)
  add(CK.makeChunkKey(0, 2, 0, 0x2c), new Uint8Array([41]));
  add(CK.makeChunkKey(0, 2, 0, 0x2f, 4), buildPalettedSubChunk(['minecraft:stone', 'minecraft:oak_planks']));

  // Chunk (3,0) Overworld — BROKEN (corrupt subchunk version byte 255) + digp with uidBroken + uidShared!
  add(CK.makeChunkKey(0, 3, 0, 0x2c), new Uint8Array([41]));
  add(CK.makeChunkKey(0, 3, 0, 0x2f, 4), new Uint8Array([255, 1, 2, 3]));
  add(CK.makeDigpKey(0, 3, 0), LDB.concatBytes([uidBroken, uidShared]));

  // Ring around (10,10) to produce a suspected hole (missing chunk with 4/4 cardinal neighbors)
  [[9, 10], [11, 10], [10, 9], [10, 11]].forEach(([x, z]) => {
    add(CK.makeChunkKey(0, x, z, 0x2c), new Uint8Array([41]));
    add(CK.makeChunkKey(0, x, z, 0x2f, 4), buildSingleBlockSubChunk('minecraft:stone'));
  });

  // Nether chunk (-2, 5) — HEALTHY (explored)
  add(CK.makeChunkKey(1, -2, 5, 0x2c), new Uint8Array([41]));
  add(CK.makeChunkKey(1, -2, 5, 0x2f, 2), buildSingleBlockSubChunk('minecraft:netherrack'));

  // End chunk (4, -1) — BROKEN (corrupt BlockEntity NBT)
  add(CK.makeChunkKey(2, 4, -1, 0x2c), new Uint8Array([41]));
  add(CK.makeChunkKey(2, 4, -1, 0x31), new Uint8Array([0x0a, 0x00, 0x00, 0x03])); // truncated compound

  // Actors
  add(LDB.concatBytes([te.encode('actorprefix'), uidBuilt]), buildActorNbt('minecraft:villager_v2', 'Trader Bob'));
  add(LDB.concatBytes([te.encode('actorprefix'), uidBroken]), buildActorNbt('minecraft:zombie'));
  add(LDB.concatBytes([te.encode('actorprefix'), uidShared]), buildActorNbt('minecraft:cow'));
  add(LDB.concatBytes([te.encode('actorprefix'), uidExplored]), buildActorNbt('minecraft:sheep'));

  // Global keys (must NEVER be treated as chunks or deleted!)
  const localPlayerData = buildActorNbt('minecraft:player');
  add(te.encode('~local_player'), localPlayerData); // exact 13 bytes!
  add(te.encode('player_server_abc123'), new Uint8Array([1, 2, 3]));
  add(te.encode('map_42'), new Uint8Array([0xaa, 0xbb]));
  add(te.encode('village_Overworld_1_INFO'), new Uint8Array([0x09]));
  add(te.encode('scoreboard'), new Uint8Array([0x0a, 0x00, 0x00, 0x00]));

  // Unknown 9-byte binary tag on chunk (0,0) — must be flagged, not silently deleted
  add(CK.makeChunkKey(0, 0, 0, 0x55), new Uint8Array([0x77]));

  // Stale key deleted by .log tombstone
  const tombKey = CK.makeChunkKey(0, 99, 99, 0x2c);
  add(tombKey, new Uint8Array([41]));

  entries.sort((a, b) => {
    const ka = LDB.splitInternalKey(a.key);
    const kb = LDB.splitInternalKey(b.key);
    const c = LDB.compareBytes(ka.userKey, kb.userKey);
    if (c !== 0) return c;
    return ka.seq > kb.seq ? -1 : 1;
  });

  const sst = LDB.buildSSTable(entries, { compType: 4, blockSize: 512 }, fflate);
  const logBatch = LDB.encodeWriteBatch(seq, [{ type: 0, userKey: tombKey }]);
  const logBytes = LDB.writeLogRecords([logBatch]);
  const manifestBytes = LDB.writeLogRecords([
    LDB.encodeVersionEdit({
      comparator: 'leveldb.BytewiseComparator',
      logNumber: 6n,
      nextFileNumber: 7n,
      lastSequence: seq,
      newFiles: [{ level: 1, fileNumber: 5, size: sst.bytes.length, smallest: sst.smallest, largest: sst.largest }]
    })
  ]);

  const levelDat = buildLevelDat({ name: '<b>Safe Name</b>', spawn: [0, 64, 0], playerPos: [8, 64, 8], playerDim: 0 });
  const zipBytes = fflate.zipSync({
    'level.dat': levelDat,
    'levelname.txt': te.encode('<b>Safe Name</b>'),
    'db/CURRENT': te.encode('MANIFEST-000004\n'),
    'db/MANIFEST-000004': manifestBytes,
    'db/000005.ldb': sst.bytes,
    'db/000006.log': logBytes
  }, { level: 6 });

  return { zipBytes, levelDat, uidBuilt, uidBroken, uidShared, uidExplored, tombKey };
}

test('CRC32C matches standard Castagnoli test vector', () => {
  const got = LDB.crc32c(te.encode('123456789'));
  assert.equal(got, 0xe3069283);
});

test('Snappy raw block decoder handles literal and copy-1 ops', () => {
  // Uncompressed len=12 ("abcdabcdabcd"): literal "abcd" (tag=(3<<2)|0=0x0c), copy-1 len=8 off=4 (tag=((8-4)<<2)|1=0x11, off=0x04)
  const src = new Uint8Array([12, 0x0c, 0x61, 0x62, 0x63, 0x64, 0x11, 0x04]);
  assert.equal(new TextDecoder().decode(LDB.decompressSnappy(src)), 'abcdabcdabcd');
});

test('SSTable supports compression types 0x00, 0x02 (zlib), and 0x04 (ZLIB_RAW)', () => {
  const entries = Array.from({ length: 40 }, (_, i) => ({
    key: LDB.makeInternalKey(te.encode('key_' + String(i).padStart(4, '0')), BigInt(i + 1), 1),
    value: te.encode('bedrock-payload-'.repeat(12) + i)
  }));
  for (const compType of [0, 2, 4]) {
    const sst = LDB.buildSSTable(entries, { compType, blockSize: 512 }, fflate);
    const read = LDB.readTable(sst.bytes, 'test.ldb', fflate);
    assert.equal(read.fatal, false);
    assert.equal(read.blockErrors.length, 0);
    assert.equal(read.records.length, entries.length);
  }
});

test('Log reader/writer handles fragmented records >65 KiB across 32 KiB boundaries', () => {
  const big = new Uint8Array(70000);
  for (let i = 0; i < big.length; i++) big[i] = i & 0xff;
  const logBytes = LDB.writeLogRecords([big]);
  const res = LDB.readLogRecords(logBytes, 'big.log');
  assert.equal(res.errors.length, 0);
  assert.equal(res.records.length, 1);
  assert.equal(LDB.equalBytes(res.records[0], big), true);
});

test('MANIFEST replay ignores files marked kDeletedFile', () => {
  const dummyKey = LDB.makeInternalKey(te.encode('a'), 1n, 1);
  const edit1 = LDB.encodeVersionEdit({
    comparator: 'leveldb.BytewiseComparator',
    logNumber: 1n,
    nextFileNumber: 10n,
    lastSequence: 1n,
    newFiles: [{ level: 1, fileNumber: 5, size: 100, smallest: dummyKey, largest: dummyKey }]
  });
  const edit2 = (() => {
    const out = [];
    LDB.writeVarint(out, 6); // kDeletedFile
    LDB.writeVarint(out, 1);
    LDB.writeVarint(out, 5);
    return new Uint8Array(out);
  })();
  const man = LDB.parseManifest(LDB.writeLogRecords([edit1, edit2]), 'MANIFEST-000001');
  assert.equal(man.files.size, 0);
});

test('Key classifier strictly protects global keys including 13-byte ~local_player', () => {
  for (const g of ['~local_player', 'player_server_1', 'map_0', 'village_Overworld_1_INFO', 'VILLAGE_x', 'AutonomousEntities', 'portals', 'scoreboard', 'BiomeData', 'tickingarea_a']) {
    assert.equal(CK.classifyKey(te.encode(g)).kind, 'global', `${g} must be global`);
  }
  const ow = CK.classifyKey(CK.makeChunkKey(0, -10, 20, 0x2f, -4));
  assert.deepEqual(ow, { kind: 'chunk', dim: 0, x: -10, z: 20, tag: 0x2f, subY: -4 });
  const ne = CK.classifyKey(CK.makeChunkKey(1, 5, -3, 0x2c));
  assert.deepEqual(ne, { kind: 'chunk', dim: 1, x: 5, z: -3, tag: 0x2c, subY: null });
  const unk = CK.classifyKey(CK.makeChunkKey(0, 0, 0, 0x55));
  assert.equal(unk.kind, 'unknown');
});

test('End-to-end Mode 1, Mode 2, Mode 3 and round-trip verification', () => {
  const fx = buildSyntheticMcworld();
  const arc = Core.unzipChecked(fx.zipBytes);
  const dbOpen = LDB.openDatabase(arc.dbFiles, { fflate });
  assert.equal(dbOpen.fatalStructure, false);
  assert.equal(dbOpen.dbIssues.length, 0);
  assert.equal(dbOpen.stats.tombstonesDropped, 1);

  const scan = CK.scanDatabaseChunks(dbOpen.live, NBT);
  assert.equal(scan.chunks.get('0:0:0').buildClass, 'built');
  assert.equal(scan.chunks.get('0:1:0').buildClass, 'explored');
  assert.equal(scan.chunks.get('0:2:0').buildClass, 'uncertain');
  assert.equal(scan.chunks.get('0:3:0').status, 'broken');
  assert.equal(scan.chunks.get('2:4:-1').status, 'broken');
  assert.equal(scan.suspectedHoles.some((h) => h.id === '0:10:10'), true);
  assert.equal(scan.sharedActorCount, 1);
  assert.equal(scan.unknownChunkTagCount, 1);
  assert.equal(scan.chunks.has('0:99:99'), false, 'Tombstoned chunk must not exist');

  // Mode 1: reset confirmed broken chunks (0:3:0 and 2:4:-1), keep shared actor!
  const m1 = Core.applyChunkReset(dbOpen, scan, { mode: 1, dimensions: [0, 1, 2], protectedIds: [] });
  assert.equal(m1.summary.chunksReset, 2);
  assert.equal(m1.summary.deletedActors, 1); // uidBroken ONLY
  assert.equal(m1.summary.preservedSharedActors, 1); // uidShared KEPT!
  const out1 = LDB.writeCompactedDatabase(m1.keptEntries, { fflate, compType: 4 });
  const zip1 = { 'level.dat': fx.levelDat };
  out1.dbFiles.forEach((v, k) => { zip1['db/' + k] = v; });
  const packed1 = fflate.zipSync(zip1, { level: 6 });
  const reopened1 = Core.unzipChecked(packed1);
  assert.equal(LDB.equalBytes(reopened1.allFiles.get('level.dat'), fx.levelDat), true, 'level.dat must stay byte-for-byte identical');
  const ver1 = LDB.verifyRoundTrip(m1.keptEntries, reopened1.dbFiles, m1.deletedKeys, fflate);
  assert.equal(ver1.ok, true, ver1.errors.join('; '));

  // Mode 1 with protection: protecting 0:3:0 leaves only 2:4:-1
  const m1p = Core.applyChunkReset(dbOpen, scan, { mode: 1, dimensions: [0, 1, 2], protectedIds: ['0:3:0'] });
  assert.equal(m1p.summary.chunksReset, 1);
  assert.equal(m1p.summary.skippedProtected, 1);

  // Mode 2: reset explored-only chunks (0:1:0 and 1:-2:5), keep built (0:0:0) & uncertain (0:2:0)
  const m2 = Core.applyChunkReset(dbOpen, scan, { mode: 2, dimensions: [0, 1, 2], protectedIds: [] });
  assert.equal(m2.summary.chunksReset, 6); // 0:1:0 + 4 suspected-ring stone chunks + 1:-2:5 Nether
  assert.equal(m2.summary.deletedActors, 1); // uidExplored only
  assert.ok(m2.keptEntries.some((e) => LDB.equalBytes(e.key, CK.makeChunkKey(0, 0, 0, 0x2c))), 'Built chunk must survive');
  assert.ok(m2.keptEntries.some((e) => LDB.equalBytes(e.key, CK.makeChunkKey(0, 2, 0, 0x2c))), 'Uncertain chunk must survive');

  // Mode 3: refuse 0 zones in selected dimension
  assert.throws(() => {
    Core.computeResetSelection(scan, { mode: 3, dimensions: [0, 1], zonesByDim: { 0: [{ x1: -16, z1: -16, x2: 16, z2: 16 }] } });
  }, /zero zones/i);

  // Mode 3: keep Overworld (0,0) with margin 0, reset all others
  const m3 = Core.applyChunkReset(dbOpen, scan, {
    mode: 3,
    dimensions: [0],
    zonesByDim: { 0: [{ x1: 0, z1: 0, x2: 15, z2: 15 }] },
    marginChunks: 0
  });
  assert.ok(m3.keptEntries.some((e) => LDB.equalBytes(e.key, CK.makeChunkKey(0, 0, 0, 0x2c))));
  assert.ok(m3.keptEntries.some((e) => LDB.equalBytes(e.key, te.encode('~local_player'))));
  assert.ok(m3.keptEntries.some((e) => LDB.equalBytes(e.key, te.encode('map_42'))));
  assert.ok(m3.keptEntries.some((e) => LDB.equalBytes(e.key, te.encode('village_Overworld_1_INFO'))));
  assert.equal(m3.summary.chunksReset, 7); // 0:1:0, 0:2:0, 0:3:0 + 4 ring chunks
});

test('Corrupted MANIFEST and corrupted SSTable block are reported explicitly', () => {
  const fx = buildSyntheticMcworld();
  const arc = Core.unzipChecked(fx.zipBytes);

  const badMan = new Map(arc.dbFiles);
  const manCopy = badMan.get('MANIFEST-000004').slice();
  manCopy[12] ^= 0xff;
  badMan.set('MANIFEST-000004', manCopy);
  const resMan = LDB.openDatabase(badMan, { fflate });
  assert.equal(resMan.fatalStructure, true);
  assert.ok(resMan.dbIssues.some((i) => i.file === 'MANIFEST-000004' && /CRC32C/i.test(i.message)));

  const badSst = new Map(arc.dbFiles);
  const sstCopy = badSst.get('000005.ldb').slice();
  sstCopy[5] ^= 0xff;
  badSst.set('000005.ldb', sstCopy);
  const resSst = LDB.openDatabase(badSst, { fflate });
  assert.ok(resSst.dbIssues.some((i) => i.file === '000005.ldb' && /CRC32C/i.test(i.message)));

  const noCur = new Map(arc.dbFiles);
  noCur.delete('CURRENT');
  assert.throws(() => LDB.openDatabase(noCur, { fflate }), /CURRENT/i);
});

test('Archive validator rejects path traversal, absolute paths, and empty files', () => {
  assert.throws(() => Core.validateArchivePath('../evil.txt'), /traversal/i);
  assert.throws(() => Core.validateArchivePath('db/../../evil.txt'), /traversal/i);
  assert.throws(() => Core.validateArchivePath('/etc/passwd'), /absolute/i);
  assert.throws(() => Core.validateArchivePath('C:\\Windows\\system32'), /absolute/i);
  assert.throws(() => Core.validateArchivePath('bad\0name'), /invalid/i);

  const evilZip = fflate.zipSync({ '../pwn.txt': te.encode('x') });
  assert.throws(() => Core.unzipChecked(evilZip), /traversal/i);
  assert.throws(() => Core.unzipChecked(new Uint8Array(0)), /empty/i);
});

test('Zip-bomb guard rejects extreme compression ratio before inflating', () => {
  // 2 MiB of zeros compresses > 1000x in DEFLATE.
  const bomb = fflate.zipSync({ 'db/000001.ldb': new Uint8Array(2 * 1024 * 1024) }, { level: 9 });
  assert.throws(() => Core.unzipChecked(bomb), /compression ratio|zip bomb/i);
});

test('Bedrock World Editor mcworld.js fixes (traversal rejection + LastPlayed seconds)', async () => {
  const evil = fflate.zipSync({ '../../escape.txt': te.encode('bad') });
  await assert.rejects(() => MCW.openArchive(evil, 'evil.mcworld'), /traversal/i);

  const demo = MCW.demoLevelDat();
  const lp = NBT.findChild(demo.level.root, 'LastPlayed');
  // Unix seconds in 2026 should be ~1.7e9, NOT milliseconds (~1.7e12)
  assert.ok(lp.value > 1_000_000_000n && lp.value < 10_000_000_000n, 'LastPlayed must be seconds');
});
