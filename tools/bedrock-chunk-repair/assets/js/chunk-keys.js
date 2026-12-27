/*
 * chunk-keys.js — Minecraft Bedrock chunk key parser, strict global-key guard,
 * subchunk / NBT validator, heuristic build detector, and Safe Zone helper.
 *
 * Works in browser main thread, Web Worker (importScripts), and Node.js.
 * Reuses ../../bedrock-world-editor/assets/js/nbt.js.
 */
(function (global) {
  'use strict';

  var MAX_CHUNK_COORD = 1875000; // +/- 30,000,000 blocks

  var DIM_NAMES = {
    0: 'Overworld',
    1: 'Nether',
    2: 'End'
  };

  var DIM_Y_RANGE = {
    0: { min: -4, max: 19, softMin: -8, softMax: 31 },
    1: { min: 0, max: 7, softMin: 0, softMax: 15 },
    2: { min: 0, max: 15, softMin: 0, softMax: 15 }
  };

  // Known Bedrock LevelChunkTag bytes (standard + legacy + modern 1.18–26.x).
  var CHUNK_TAGS = new Set([
    0x2b, // Data3D
    0x2c, // Version
    0x2d, // Data2D
    0x2e, // Data2DLegacy
    0x2f, // SubChunkPrefix (+ signed int8 Y)
    0x30, // LegacyTerrain
    0x31, // BlockEntity
    0x32, // Entity (legacy pre-1.18.30)
    0x33, // PendingTicks
    0x34, // LegacyBlockExtraData
    0x35, // BiomeState
    0x36, // FinalizedState
    0x37, // ConversionData
    0x38, // BorderBlocks
    0x39, // HardcodedSpawners
    0x3a, // RandomTicks
    0x3b, // Checksums
    0x3d, // GenerationSeed
    0x3e, // GeneratedPreCavesAndCliffsBlending
    0x3f, // BlendingBiomeHeight
    0x40, // MetaDataHash
    0x41, // BlendingData
    0x42, // ActorDigestVersion
    0x76  // LegacyVersion
  ]);

  var TAG_NAMES = {
    0x2b: 'Data3D',
    0x2c: 'Version',
    0x2d: 'Data2D',
    0x2e: 'Data2DLegacy',
    0x2f: 'SubChunk',
    0x30: 'LegacyTerrain',
    0x31: 'BlockEntity',
    0x32: 'Entity',
    0x33: 'PendingTicks',
    0x34: 'LegacyBlockExtraData',
    0x35: 'BiomeState',
    0x36: 'FinalizedState',
    0x37: 'ConversionData',
    0x38: 'BorderBlocks',
    0x39: 'HardcodedSpawners',
    0x3a: 'RandomTicks',
    0x3b: 'Checksums',
    0x3d: 'GenerationSeed',
    0x3e: 'PreCavesBlending',
    0x3f: 'BlendingBiomeHeight',
    0x40: 'MetaDataHash',
    0x41: 'BlendingData',
    0x42: 'ActorDigestVersion',
    0x76: 'LegacyVersion'
  };

  // Global / non-chunk ASCII prefixes that MUST NEVER be classified as chunk keys.
  // Note: "~local_player" is 13 bytes — same length as a Nether/End chunk key!
  var GLOBAL_PREFIXES = [
    '~',
    'player',
    'map_',
    'village',
    'VILLAGE_',
    'tickingarea',
    'posTrackDB',
    'structuretemplate',
    'AutonomousEntities',
    'BiomeData',
    'portals',
    'scoreboard',
    'schedulerWT',
    'mobevents',
    'LevelChunkMetaData',
    'DynamicProperties',
    'RealmsStories',
    'Overworld',
    'Nether',
    'TheEnd',
    'game_',
    'sst_',
    'digp_',
    'Dimension'
  ];

  // Heuristic block lists for Mode 2 ("likely built" vs "likely explored only" vs "uncertain").
  // Strong crafted/player-base indicators:
  var STRONG_BUILT_BLOCKS = /(?:crafting_table|furnace|blast_furnace|smoker|chest|trapped_chest|ender_chest|barrel|shulker_box|hopper|dropper|dispenser|anvil|enchanting_table|brewing_stand|beacon|lectern|jukebox|note_block|smithing_table|grindstone|stonecutter|loom|cartography_table|composter|fletching_table|campfire|soul_campfire|bed$|_bed$|redstone|repeater|comparator|piston|sticky_piston|observer|target|daylight_detector|lever|button|pressure_plate|tripwire|scaffolding|ladder|lantern|soul_lantern|torch|wall_torch|glowstone|sea_lantern|shroomlight|bookshelf|chiseled_bookshelf|stained_glass|glass_pane|^glass$|tinted_glass|iron_bars|iron_door|iron_trapdoor|concrete|concrete_powder|glazed_terracotta|wool$|carpet$|item_frame|painting|flower_pot|cake|beehive|lodestone|respawn_anchor|conduit|end_crystal|lightning_rod|copper_bulb|crafter|command_block|structure_block|jigsaw|barrier)/;

  // Ambiguous blocks: common in player builds AND in villages/mineshafts/strongholds/dungeons.
  var AMBIGUOUS_BLOCKS = /(?:planks$|_planks$|cobblestone|mossy_cobblestone|stonebrick|stone_bricks|brick_block|^bricks$|_stairs$|_slab$|_wall$|_fence$|fence_gate|_door$|trapdoor|^rail$|golden_rail|detector_rail|activator_rail|sign$|hanging_sign|banner$|bookshelf|hay_block|obsidian|crying_obsidian|polished_|smooth_stone|chiseled_|cut_|tiled_|nether_brick|purpur_|quartz_block|prismarine|end_bricks|end_stone_bricks|wood$)/;

  // Natural blocks excluded from built detection even if regex overlaps.
  var NATURAL_EXCLUSIONS = new Set([
    'minecraft:bedrock', 'minecraft:stone', 'minecraft:deepslate', 'minecraft:dirt',
    'minecraft:grass_block', 'minecraft:grass', 'minecraft:sand', 'minecraft:red_sand',
    'minecraft:gravel', 'minecraft:water', 'minecraft:flowing_water', 'minecraft:lava',
    'minecraft:flowing_lava', 'minecraft:air', 'minecraft:netherrack', 'minecraft:end_stone',
    'minecraft:basalt', 'minecraft:blackstone', 'minecraft:soul_sand', 'minecraft:soul_soil',
    'minecraft:terracotta', 'minecraft:hardened_clay', 'minecraft:red_sandstone', 'minecraft:sandstone',
    'minecraft:tuff', 'minecraft:calcite', 'minecraft:granite', 'minecraft:diorite', 'minecraft:andesite'
  ]);

  var NATURAL_BLOCK_ENTITIES = new Set([
    'MobSpawner', 'BrushableBlock', 'SculkSensor', 'SculkCatalyst', 'SculkShrieker', 'TrialSpawner', 'Vault', 'Beehive'
  ]);

  var PLAYER_ACTOR_TAGS = ['CustomName', 'IsTamed', 'Sitting', 'ShowBottom'];
  var PLAYER_ACTOR_IDS = new Set([
    'minecraft:armor_stand', 'minecraft:painting', 'minecraft:item_frame',
    'minecraft:glow_item_frame', 'minecraft:boat', 'minecraft:chest_boat',
    'minecraft:minecart', 'minecraft:chest_minecart', 'minecraft:hopper_minecart',
    'minecraft:tnt_minecart', 'minecraft:villager_v2', 'minecraft:villager',
    'minecraft:iron_golem', 'minecraft:snow_golem', 'minecraft:allay'
  ]);

  var VALID_BITS_PER_BLOCK = new Set([0, 1, 2, 3, 4, 5, 6, 8, 16]);

  function startsWithAscii(bytes, str) {
    if (bytes.length < str.length) return false;
    for (var i = 0; i < str.length; i++) {
      if (bytes[i] !== str.charCodeAt(i)) return false;
    }
    return true;
  }

  function bytesToHex(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) {
      var h = bytes[i].toString(16);
      s += h.length === 1 ? '0' + h : h;
    }
    return s;
  }

  function chunkId(dim, x, z) {
    return dim + ':' + x + ':' + z;
  }

  function parseChunkId(id) {
    var parts = id.split(':');
    return { dim: Number(parts[0]), x: Number(parts[1]), z: Number(parts[2]) };
  }

  function isReasonableCoord(x, z) {
    return Math.abs(x) <= MAX_CHUNK_COORD && Math.abs(z) <= MAX_CHUNK_COORD;
  }

  function isExactAsciiPrefix(bytes) {
    for (var i = 0; i < GLOBAL_PREFIXES.length; i++) {
      if (startsWithAscii(bytes, GLOBAL_PREFIXES[i])) return true;
    }
    return false;
  }

  /**
   * Classify a raw LevelDB user key.
   * Never guesses global keys as chunks!
   */
  function classifyKey(key) {
    if (!key || key.length === 0) return { kind: 'global', reason: 'empty' };

    if (startsWithAscii(key, 'actorprefix') && key.length === 19) {
      return { kind: 'actor', uidHex: bytesToHex(key.subarray(11, 19)) };
    }
    if (startsWithAscii(key, 'digp') && (key.length === 12 || key.length === 16)) {
      var ddv = new DataView(key.buffer, key.byteOffset, key.byteLength);
      var dx = ddv.getInt32(4, true);
      var dz = ddv.getInt32(8, true);
      var ddim = key.length === 16 ? ddv.getInt32(12, true) : 0;
      if ((ddim === 0 || ddim === 1 || ddim === 2) && isReasonableCoord(dx, dz)) {
        return { kind: 'digp', dim: ddim, x: dx, z: dz };
      }
      return { kind: 'global', reason: 'digp-out-of-range' };
    }
    if (isExactAsciiPrefix(key)) {
      return { kind: 'global', reason: 'known-prefix' };
    }

    var dv = new DataView(key.buffer, key.byteOffset, key.byteLength);
    if (key.length === 9 || key.length === 10) {
      var cx = dv.getInt32(0, true);
      var cz = dv.getInt32(4, true);
      var tag = key[8];
      if (!isReasonableCoord(cx, cz)) return { kind: 'global', reason: 'coord-range' };
      if (tag === 0x2f) {
        if (key.length === 10) {
          return { kind: 'chunk', dim: 0, x: cx, z: cz, tag: tag, subY: dv.getInt8(9) };
        }
        return { kind: 'global', reason: 'subchunk-bad-len' };
      }
      if (key.length === 9 && CHUNK_TAGS.has(tag)) {
        return { kind: 'chunk', dim: 0, x: cx, z: cz, tag: tag, subY: null };
      }
      // Flag unknown 9-byte keys separately; never auto-delete them as chunks.
      return { kind: 'unknown', dim: 0, x: cx, z: cz, tag: tag, reason: 'unknown-tag' };
    }

    if (key.length === 13 || key.length === 14) {
      var nx = dv.getInt32(0, true);
      var nz = dv.getInt32(4, true);
      var ndim = dv.getInt32(8, true);
      var ntag = key[12];
      if ((ndim === 1 || ndim === 2) && isReasonableCoord(nx, nz)) {
        if (ntag === 0x2f) {
          if (key.length === 14) {
            return { kind: 'chunk', dim: ndim, x: nx, z: nz, tag: ntag, subY: dv.getInt8(13) };
          }
          return { kind: 'global', reason: 'subchunk-bad-len' };
        }
        if (key.length === 13 && CHUNK_TAGS.has(ntag)) {
          return { kind: 'chunk', dim: ndim, x: nx, z: nz, tag: ntag, subY: null };
        }
        return { kind: 'unknown', dim: ndim, x: nx, z: nz, tag: ntag, reason: 'unknown-tag' };
      }
    }

    return { kind: 'global', reason: 'non-chunk-shape' };
  }

  function makeChunkKey(dim, x, z, tag, subY) {
    var hasDim = dim !== 0;
    var hasSub = subY !== undefined && subY !== null;
    var out = new Uint8Array(8 + (hasDim ? 4 : 0) + 1 + (hasSub ? 1 : 0));
    var dv = new DataView(out.buffer);
    dv.setInt32(0, x, true);
    dv.setInt32(4, z, true);
    var p = 8;
    if (hasDim) {
      dv.setInt32(p, dim, true);
      p += 4;
    }
    out[p++] = tag;
    if (hasSub) dv.setInt8(p, subY);
    return out;
  }

  function makeDigpKey(dim, x, z) {
    var out = new Uint8Array(dim === 0 ? 12 : 16);
    out[0] = 0x64; out[1] = 0x69; out[2] = 0x67; out[3] = 0x70; // "digp"
    var dv = new DataView(out.buffer);
    dv.setInt32(4, x, true);
    dv.setInt32(8, z, true);
    if (dim !== 0) dv.setInt32(12, dim, true);
    return out;
  }

  /* -------------------------------------------- Concatenated LE NBT reader */

  function parseConcatenatedNbt(bytes, NBT) {
    var roots = [];
    var offset = 0;
    while (offset < bytes.length) {
      var res = NBT.parse(bytes, { littleEndian: true, offset: offset });
      if (!res || res.consumed <= 0) throw new Error('NBT parser made no progress at byte ' + offset);
      roots.push(res.root);
      offset += res.consumed;
    }
    return roots;
  }

  /* --------------------------------------------- SubChunk (0x2f) validator */

  function inspectSubChunk(bytes, dim, keySubY, NBT) {
    var issues = [];
    var paletteBlocks = [];
    var range = DIM_Y_RANGE[dim] || DIM_Y_RANGE[0];
    if (keySubY < range.softMin || keySubY > range.softMax) {
      issues.push('SubChunk Y index ' + keySubY + ' out of valid range for ' + (DIM_NAMES[dim] || ('dim ' + dim)));
    }
    if (!bytes || bytes.length < 2) {
      issues.push('SubChunk Y=' + keySubY + ' data is truncated (' + (bytes ? bytes.length : 0) + ' bytes)');
      return { ok: false, issues: issues, paletteBlocks: paletteBlocks };
    }
    var version = bytes[0];
    if (version === 1) {
      // Legacy single-layer paletted format (v1)
      return inspectPalettedLayers(bytes, 1, 1, keySubY, NBT, issues, paletteBlocks);
    }
    if (version === 8) {
      var count8 = bytes[1];
      if (count8 === 0 || count8 > 16) {
        issues.push('SubChunk v8 Y=' + keySubY + ' invalid storage layer count: ' + count8);
        return { ok: false, issues: issues, paletteBlocks: paletteBlocks };
      }
      return inspectPalettedLayers(bytes, 2, count8, keySubY, NBT, issues, paletteBlocks);
    }
    if (version === 9) {
      if (bytes.length < 3) {
        issues.push('SubChunk v9 Y=' + keySubY + ' truncated header');
        return { ok: false, issues: issues, paletteBlocks: paletteBlocks };
      }
      var count9 = bytes[1];
      if (count9 > 16) {
        issues.push('SubChunk v9 Y=' + keySubY + ' invalid storage layer count: ' + count9);
        return { ok: false, issues: issues, paletteBlocks: paletteBlocks };
      }
      if (count9 === 0) {
        return { ok: issues.length === 0, issues: issues, paletteBlocks: paletteBlocks };
      }
      return inspectPalettedLayers(bytes, 3, count9, keySubY, NBT, issues, paletteBlocks);
    }
    if (version === 0 || version === 2 || version === 3 || version === 4 || version === 5 || version === 6 || version === 7) {
      // Very old flat 4096-block legacy subchunk format (1 byte version + 4096 block IDs + 2048 data bytes)
      if (bytes.length < 1 + 4096 + 2048) {
        issues.push('Legacy subchunk v' + version + ' Y=' + keySubY + ' truncated (' + bytes.length + ' bytes)');
        return { ok: false, issues: issues, paletteBlocks: paletteBlocks };
      }
      return { ok: issues.length === 0, issues: issues, paletteBlocks: paletteBlocks, legacy: true };
    }
    issues.push('SubChunk Y=' + keySubY + ' unknown version byte: ' + version);
    return { ok: false, issues: issues, paletteBlocks: paletteBlocks };
  }

  function inspectPalettedLayers(bytes, startPos, layerCount, keySubY, NBT, issues, paletteBlocks) {
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var pos = startPos;
    for (var l = 0; l < layerCount; l++) {
      if (pos >= bytes.length) {
        issues.push('SubChunk Y=' + keySubY + ' layer ' + l + ' truncated header');
        return { ok: false, issues: issues, paletteBlocks: paletteBlocks };
      }
      var header = bytes[pos++];
      var isRuntime = (header & 1) === 1;
      var bitsPerBlock = header >> 1;
      if (bitsPerBlock === 127) {
        // Bedrock "copy previous / empty" sentinel layer
        continue;
      }
      if (!VALID_BITS_PER_BLOCK.has(bitsPerBlock)) {
        issues.push('SubChunk Y=' + keySubY + ' layer ' + l + ' invalid bits-per-block: ' + bitsPerBlock);
        return { ok: false, issues: issues, paletteBlocks: paletteBlocks };
      }
      if (bitsPerBlock > 0) {
        var blocksPerWord = Math.floor(32 / bitsPerBlock);
        var words = Math.ceil(4096 / blocksPerWord);
        var wordBytes = words * 4;
        if (pos + wordBytes > bytes.length) {
          issues.push('SubChunk Y=' + keySubY + ' layer ' + l + ' truncated block indices');
          return { ok: false, issues: issues, paletteBlocks: paletteBlocks };
        }
        pos += wordBytes;
      }
      if (isRuntime) {
        // Runtime palette IDs (not normally persisted in saved chunks).
        if (bitsPerBlock === 0) pos += 4;
        else {
          if (pos + 4 > bytes.length) {
            issues.push('SubChunk Y=' + keySubY + ' layer ' + l + ' truncated runtime palette');
            return { ok: false, issues: issues, paletteBlocks: paletteBlocks };
          }
          var rpCount = dv.getInt32(pos, true);
          pos += 4 + rpCount * 4;
        }
        continue;
      }
      var palCount = 1;
      if (bitsPerBlock !== 0) {
        if (pos + 4 > bytes.length) {
          issues.push('SubChunk Y=' + keySubY + ' layer ' + l + ' truncated palette count');
          return { ok: false, issues: issues, paletteBlocks: paletteBlocks };
        }
        palCount = dv.getInt32(pos, true);
        pos += 4;
      }
      if (palCount <= 0 || palCount > 4096) {
        issues.push('SubChunk Y=' + keySubY + ' layer ' + l + ' bad palette count: ' + palCount);
        return { ok: false, issues: issues, paletteBlocks: paletteBlocks };
      }
      for (var pi = 0; pi < palCount; pi++) {
        try {
          var parsed = NBT.parse(bytes, { littleEndian: true, offset: pos });
          pos += parsed.consumed;
          var nameTag = NBT.findChild(parsed.root, 'name');
          if (nameTag && typeof nameTag.value === 'string') {
            paletteBlocks.push(nameTag.value);
          }
        } catch (err) {
          issues.push('SubChunk Y=' + keySubY + ' layer ' + l + ' corrupt palette NBT #' + pi + ': ' + err.message);
          return { ok: false, issues: issues, paletteBlocks: paletteBlocks };
        }
      }
    }
    return { ok: issues.length === 0, issues: issues, paletteBlocks: paletteBlocks };
  }

  /* ------------------------------------------ Heuristic build classification */

  function classifyChunkBuild(chunk) {
    if (chunk.status === 'broken') {
      return { verdict: 'uncertain', reasons: ['Chunk has corrupt/unreadable data'] };
    }
    var strongHits = [];
    var ambigHits = [];
    var beHits = [];
    var actorHits = [];

    if (chunk.blockEntityIds) {
      chunk.blockEntityIds.forEach(function (id) {
        if (!NATURAL_BLOCK_ENTITIES.has(id)) beHits.push(id);
      });
    }
    if (chunk.paletteSet) {
      chunk.paletteSet.forEach(function (rawName) {
        if (NATURAL_EXCLUSIONS.has(rawName)) return;
        var shortName = rawName.replace(/^minecraft:/, '');
        if (STRONG_BUILT_BLOCKS.test(shortName)) {
          if (strongHits.length < 6) strongHits.push(shortName);
        } else if (AMBIGUOUS_BLOCKS.test(shortName)) {
          if (ambigHits.length < 6) ambigHits.push(shortName);
        }
      });
    }
    if (chunk.playerActors) {
      actorHits = chunk.playerActors.slice(0, 4);
    }

    if (beHits.length > 0 || actorHits.length > 0 || strongHits.length >= 2) {
      var reasons = [];
      if (beHits.length) reasons.push('Block entities: ' + beHits.slice(0, 3).join(', '));
      if (actorHits.length) reasons.push('Entities: ' + actorHits.slice(0, 3).join(', '));
      if (strongHits.length) reasons.push('Crafted blocks: ' + strongHits.slice(0, 4).join(', '));
      return { verdict: 'built', reasons: reasons };
    }
    if (strongHits.length === 1 || ambigHits.length >= 1) {
      var uReasons = [];
      if (strongHits.length) uReasons.push('Crafted block: ' + strongHits[0]);
      if (ambigHits.length) uReasons.push('Structure/build blocks: ' + ambigHits.slice(0, 3).join(', '));
      return { verdict: 'uncertain', reasons: uReasons };
    }
    return { verdict: 'explored', reasons: ['No crafted blocks, block entities, or named/tamed mobs detected'] };
  }

  /* ---------------------------------------- Safe Zone geometry (Mode 3) */

  function normalizeZone(zone, marginChunks) {
    var m = Math.max(0, Math.floor(Number(marginChunks) || 0));
    var minBX = Math.min(Math.floor(Number(zone.x1)), Math.floor(Number(zone.x2)));
    var maxBX = Math.max(Math.floor(Number(zone.x1)), Math.floor(Number(zone.x2)));
    var minBZ = Math.min(Math.floor(Number(zone.z1)), Math.floor(Number(zone.z2)));
    var maxBZ = Math.max(Math.floor(Number(zone.z1)), Math.floor(Number(zone.z2)));
    return {
      minCX: Math.floor(minBX / 16) - m,
      maxCX: Math.floor(maxBX / 16) + m,
      minCZ: Math.floor(minBZ / 16) - m,
      maxCZ: Math.floor(maxBZ / 16) + m
    };
  }

  function isChunkInAnyZone(cx, cz, zones, marginChunks) {
    for (var i = 0; i < zones.length; i++) {
      var nz = normalizeZone(zones[i], marginChunks);
      if (cx >= nz.minCX && cx <= nz.maxCX && cz >= nz.minCZ && cz <= nz.maxCZ) return true;
    }
    return false;
  }

  /* ------------------------------------ Full DB chunk scan & hole detector */

  function scanDatabaseChunks(liveMap, NBT, options) {
    var opts = options || {};
    var onProgress = opts.onProgress || function () {};
    var shouldCancel = opts.shouldCancel || function () { return false; };

    var chunks = new Map(); // id -> chunk summary
    var actorIndex = new Map(); // uidHex -> { key, value, refs: Set<chunkId>, corrupt, info }
    var globalCount = 0;
    var unknownKeys = [];
    var digpRefsByChunk = new Map(); // chunkId -> uidHex[]
    var totalKeys = liveMap.size;
    var keysDone = 0;
    var playerInfo = null;

    function ensureChunk(dim, x, z) {
      var id = chunkId(dim, x, z);
      var c = chunks.get(id);
      if (!c) {
        c = {
          id: id,
          dim: dim,
          x: x,
          z: z,
          recordCount: 0,
          subChunkCount: 0,
          hasVersion: false,
          hasTerrain: false,
          hasDigp: false,
          status: 'healthy', // healthy | broken
          reasons: [],
          unknownTags: [],
          paletteSet: new Set(),
          blockEntityIds: [],
          playerActors: [],
          actorCount: 0,
          bytesTotal: 0,
          buildClass: 'explored',
          buildReasons: []
        };
        chunks.set(id, c);
      }
      return c;
    }

    function markBroken(c, msg) {
      c.status = 'broken';
      if (c.reasons.length < 8 && c.reasons.indexOf(msg) === -1) c.reasons.push(msg);
    }

    // Pass 1: classify keys, validate individual records, collect actor refs & ~local_player.
    liveMap.forEach(function (entry) {
      if (keysDone % 500 === 0 && shouldCancel()) throw new Error('__CANCELLED__');
      keysDone += 1;

      var info = classifyKey(entry.key);
      if (info.kind === 'global') {
        globalCount += 1;
        // Read ~local_player coordinates read-only for Safe Zone warnings.
        if (entry.key.length === 13 && startsWithAscii(entry.key, '~local_player')) {
          try {
            var pParsed = NBT.parse(entry.value, { littleEndian: true, offset: 0 });
            var posTag = NBT.findChild(pParsed.root, 'Pos');
            var dimTag = NBT.findChild(pParsed.root, 'DimensionId');
            if (posTag && posTag.value && posTag.value.items && posTag.value.items.length === 3) {
              playerInfo = {
                x: Number(posTag.value.items[0].value),
                y: Number(posTag.value.items[1].value),
                z: Number(posTag.value.items[2].value),
                dim: dimTag ? Number(dimTag.value) : 0,
                source: 'db:~local_player'
              };
            }
          } catch (e) {
            // Non-fatal here; ~local_player is reported elsewhere if needed.
          }
        }
        return;
      }

      if (info.kind === 'unknown') {
        unknownKeys.push({ dim: info.dim, x: info.x, z: info.z, tag: info.tag, size: entry.value.length });
        return;
      }

      if (info.kind === 'actor') {
        var aRec = {
          key: entry.key,
          value: entry.value,
          refs: new Set(),
          corrupt: false,
          playerLabel: null
        };
        try {
          var aParsed = NBT.parse(entry.value, { littleEndian: true, offset: 0 });
          var idTag = NBT.findChild(aParsed.root, 'identifier');
          var entId = idTag && typeof idTag.value === 'string' ? idTag.value : '';
          var hasPlayerTag = false;
          for (var pt = 0; pt < PLAYER_ACTOR_TAGS.length; pt++) {
            var t = NBT.findChild(aParsed.root, PLAYER_ACTOR_TAGS[pt]);
            if (t && t.value && t.value !== '' && t.value !== 0) {
              hasPlayerTag = true;
              break;
            }
          }
          if (hasPlayerTag || PLAYER_ACTOR_IDS.has(entId)) {
            aRec.playerLabel = entId || 'named-entity';
          }
        } catch (err) {
          aRec.corrupt = true;
        }
        actorIndex.set(info.uidHex, aRec);
        return;
      }

      if (info.kind === 'digp') {
        var dc = ensureChunk(info.dim, info.x, info.z);
        dc.recordCount += 1;
        dc.hasDigp = true;
        dc.bytesTotal += entry.value.length;
        if (entry.value.length % 8 !== 0) {
          markBroken(dc, 'Corrupt digp actor digest length (' + entry.value.length + ' bytes, not multiple of 8)');
        }
        var refs = [];
        for (var off = 0; off + 8 <= entry.value.length; off += 8) {
          refs.push(bytesToHex(entry.value.subarray(off, off + 8)));
        }
        digpRefsByChunk.set(dc.id, refs);
        dc.actorCount = refs.length;
        return;
      }

      if (info.kind === 'chunk') {
        var c = ensureChunk(info.dim, info.x, info.z);
        c.recordCount += 1;
        c.bytesTotal += entry.value.length;

        if (info.tag === 0x2c || info.tag === 0x76) {
          c.hasVersion = true;
          if (entry.value.length < 1) markBroken(c, 'Empty Version record');
        } else if (info.tag === 0x2f) {
          c.hasTerrain = true;
          c.subChunkCount += 1;
          var subRes = inspectSubChunk(entry.value, info.dim, info.subY, NBT);
          if (!subRes.ok) {
            subRes.issues.forEach(function (msg) { markBroken(c, msg); });
          }
          for (var pb = 0; pb < subRes.paletteBlocks.length; pb++) {
            c.paletteSet.add(subRes.paletteBlocks[pb]);
          }
        } else if (info.tag === 0x30) {
          c.hasTerrain = true;
        } else if (info.tag === 0x31) {
          try {
            var bes = parseConcatenatedNbt(entry.value, NBT);
            for (var bi = 0; bi < bes.length; bi++) {
              var bid = NBT.findChild(bes[bi], 'id');
              if (bid && typeof bid.value === 'string') c.blockEntityIds.push(bid.value);
            }
          } catch (beErr) {
            markBroken(c, 'Corrupt BlockEntity NBT: ' + beErr.message);
          }
        } else if (info.tag === 0x32) {
          try {
            var ents = parseConcatenatedNbt(entry.value, NBT);
            for (var ei = 0; ei < ents.length; ei++) {
              var eid = NBT.findChild(ents[ei], 'identifier');
              if (eid && typeof eid.value === 'string' && PLAYER_ACTOR_IDS.has(eid.value)) {
                c.playerActors.push(eid.value);
              }
            }
          } catch (eErr) {
            markBroken(c, 'Corrupt legacy Entity NBT: ' + eErr.message);
          }
        } else if (info.tag === 0x2b) {
          if (entry.value.length < 512) markBroken(c, 'Truncated Data3D record (' + entry.value.length + ' bytes)');
        } else if (info.tag === 0x2d) {
          if (entry.value.length !== 768) markBroken(c, 'Bad Data2D length (' + entry.value.length + ', expected 768)');
        } else if (info.tag === 0x36) {
          if (entry.value.length !== 4) markBroken(c, 'Bad FinalizedState length (' + entry.value.length + ', expected 4)');
        }
      }

      if (keysDone % 250 === 0 || keysDone === totalKeys) {
        onProgress({ done: keysDone, total: Math.max(1, totalKeys), stage: 'keys' });
      }
    });

    // Attach unknown keys that match an existing chunk coordinate.
    var orphanUnknownKeys = 0;
    for (var ui = 0; ui < unknownKeys.length; ui++) {
      var uk = unknownKeys[ui];
      var match = chunks.get(chunkId(uk.dim, uk.x, uk.z));
      if (match) match.unknownTags.push(uk.tag);
      else orphanUnknownKeys += 1;
    }

    // Link digp -> actorprefix references & detect corrupt actors referenced by chunks.
    var sharedActorCount = 0;
    var danglingActorRefs = 0;
    digpRefsByChunk.forEach(function (refs, cid) {
      var c = chunks.get(cid);
      for (var ri = 0; ri < refs.length; ri++) {
        var uid = refs[ri];
        var aRec = actorIndex.get(uid);
        if (!aRec) {
          danglingActorRefs += 1;
          continue;
        }
        aRec.refs.add(cid);
        if (aRec.corrupt && c) {
          markBroken(c, 'Corrupt linked entity NBT (actorprefix ' + uid.slice(0, 8) + '…)');
        }
        if (aRec.playerLabel && c && c.playerActors.length < 6) {
          c.playerActors.push(aRec.playerLabel);
        }
      }
    });
    actorIndex.forEach(function (aRec) {
      if (aRec.refs.size > 1) sharedActorCount += 1;
    });

    // Flag chunks that have metadata/digp without any version or terrain records,
    // and classify Mode 2 build likelihood.
    var dimSummaries = {
      0: { dim: 0, name: 'Overworld', total: 0, healthy: 0, broken: 0, suspectedHoles: 0, built: 0, explored: 0, uncertain: 0 },
      1: { dim: 1, name: 'Nether', total: 0, healthy: 0, broken: 0, suspectedHoles: 0, built: 0, explored: 0, uncertain: 0 },
      2: { dim: 2, name: 'End', total: 0, healthy: 0, broken: 0, suspectedHoles: 0, built: 0, explored: 0, uncertain: 0 }
    };

    var chunksDone = 0;
    var totalChunks = chunks.size;
    var chunkLookup = { 0: new Set(), 1: new Set(), 2: new Set() };

    chunks.forEach(function (c) {
      if (chunksDone % 500 === 0 && shouldCancel()) throw new Error('__CANCELLED__');
      if (!c.hasTerrain && !c.hasVersion && c.hasDigp) {
        markBroken(c, 'Orphan actor digest (digp) with no chunk terrain or version data');
      }
      var bc = classifyChunkBuild(c);
      c.buildClass = bc.verdict;
      c.buildReasons = bc.reasons;

      // Drop heavy Set before returning summaries to UI.
      c.uniqueBlocks = c.paletteSet.size;
      delete c.paletteSet;

      var ds = dimSummaries[c.dim];
      if (ds) {
        ds.total += 1;
        if (c.status === 'broken') ds.broken += 1;
        else ds.healthy += 1;
        ds[c.buildClass] += 1;
      }
      if (chunkLookup[c.dim]) chunkLookup[c.dim].add(c.x + ',' + c.z);
      chunksDone += 1;
      if (chunksDone % 250 === 0 || chunksDone === totalChunks) {
        onProgress({ done: chunksDone, total: Math.max(1, totalChunks), stage: 'classify' });
      }
    });

    // Pass 3: detect suspected holes (missing chunk surrounded by saved chunks).
    // Never presented as certain! Opt-in only.
    var suspectedHoles = [];
    var MAX_SUSPECTED = 25000;
    [0, 1, 2].forEach(function (dim) {
      var saved = chunkLookup[dim];
      if (!saved || saved.size < 3) return;
      var candidates = new Map();
      saved.forEach(function (coord) {
        var sp = coord.split(',');
        var cx = Number(sp[0]);
        var cz = Number(sp[1]);
        var dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
        for (var i = 0; i < dirs.length; i++) {
          var nx = cx + dirs[i][0];
          var nz = cz + dirs[i][1];
          var nk = nx + ',' + nz;
          if (!saved.has(nk)) {
            candidates.set(nk, (candidates.get(nk) || 0) + 1);
          }
        }
      });
      candidates.forEach(function (cardCount, coord) {
        if (suspectedHoles.length >= MAX_SUSPECTED) return;
        if (cardCount >= 3) {
          var sp = coord.split(',');
          var hx = Number(sp[0]);
          var hz = Number(sp[1]);
          // Check diagonal count too for context
          var diag = 0;
          [[-1, -1], [-1, 1], [1, -1], [1, 1]].forEach(function (d) {
            if (saved.has((hx + d[0]) + ',' + (hz + d[1]))) diag += 1;
          });
          suspectedHoles.push({
            id: chunkId(dim, hx, hz),
            dim: dim,
            x: hx,
            z: hz,
            neighborsCard: cardCount,
            neighborsDiag: diag
          });
          dimSummaries[dim].suspectedHoles += 1;
        }
      });
    });

    return {
      chunks: chunks,
      suspectedHoles: suspectedHoles,
      dimSummaries: dimSummaries,
      actorRefs: actorIndex,
      digpRefsByChunk: digpRefsByChunk,
      globalKeyCount: globalCount,
      unknownChunkTagCount: unknownKeys.length - orphanUnknownKeys,
      orphanUnknownKeyCount: orphanUnknownKeys,
      sharedActorCount: sharedActorCount,
      danglingActorRefs: danglingActorRefs,
      playerInfo: playerInfo
    };
  }

  var api = {
    DIM_NAMES: DIM_NAMES,
    CHUNK_TAGS: CHUNK_TAGS,
    TAG_NAMES: TAG_NAMES,
    GLOBAL_PREFIXES: GLOBAL_PREFIXES,
    MAX_CHUNK_COORD: MAX_CHUNK_COORD,
    chunkId: chunkId,
    parseChunkId: parseChunkId,
    classifyKey: classifyKey,
    makeChunkKey: makeChunkKey,
    makeDigpKey: makeDigpKey,
    parseConcatenatedNbt: parseConcatenatedNbt,
    inspectSubChunk: inspectSubChunk,
    classifyChunkBuild: classifyChunkBuild,
    normalizeZone: normalizeZone,
    isChunkInAnyZone: isChunkInAnyZone,
    scanDatabaseChunks: scanDatabaseChunks
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.ChunkKeys = api;
})(typeof window !== 'undefined' ? window : globalThis);
