/* The Antigle — Clean-Room Structure, NBT, Java->Bedrock & Armor-Stand Hologram Engine
 * Supports: .mcstructure (Bedrock), .litematic, .schem (v1-v3), .schematic, .nbt (Java)
 * Exports : .mcstructure (Bedrock NBT), Hologram .mcpack (Armor Stand), Behavior Pack .mcpack (/structure load)
 * Credits / Architecture Inspiration: HoloPrint (concept) & Structura (MIT License, camerin).
 */
(function (root, factory) {
  var api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.AntigleStructure = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var TEXT_DEC = new TextDecoder('utf-8');
  var TEXT_ENC = new TextEncoder();

  var TAG = {
    END: 0,
    BYTE: 1,
    SHORT: 2,
    INT: 3,
    LONG: 4,
    FLOAT: 5,
    DOUBLE: 6,
    BYTE_ARRAY: 7,
    STRING: 8,
    LIST: 9,
    COMPOUND: 10,
    INT_ARRAY: 11,
    LONG_ARRAY: 12,
  };

  /* ------------------------------------------------------------- Compression */

  async function maybeDecompress(rawBytes) {
    var u8 = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
    if (u8.length < 2) return u8;
    var isGzip = u8[0] === 0x1f && u8[1] === 0x8b;
    var isZlib = u8[0] === 0x78 && (u8[1] === 0x01 || u8[1] === 0x5e || u8[1] === 0x9c || u8[1] === 0xda);
    if (!isGzip && !isZlib) return u8;

    if (typeof root.DecompressionStream === 'function') {
      var fmt = isGzip ? 'gzip' : 'deflate';
      var ds = new root.DecompressionStream(fmt);
      var writer = ds.writable.getWriter();
      writer.write(u8);
      writer.close();
      var buf = await new Response(ds.readable).arrayBuffer();
      return new Uint8Array(buf);
    }

    if (typeof require === 'function') {
      var zlib = require('node:zlib');
      return new Uint8Array(isGzip ? zlib.gunzipSync(u8) : zlib.inflateSync(u8));
    }

    throw new Error('This browser does not support gzip/zlib decompression (DecompressionStream missing).');
  }

  async function gzipCompress(rawBytes) {
    var u8 = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
    if (typeof root.CompressionStream === 'function') {
      var cs = new root.CompressionStream('gzip');
      var w = cs.writable.getWriter();
      w.write(u8);
      w.close();
      return new Uint8Array(await new Response(cs.readable).arrayBuffer());
    }
    if (typeof require === 'function') {
      return new Uint8Array(require('node:zlib').gzipSync(u8));
    }
    throw new Error('GZip compression unavailable in this environment.');
  }

  /* ---------------------------------------------------------------- Binary NBT */

  function readNbt(bytes, littleEndian) {
    var u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    var le = !!littleEndian;
    var pos = 0;

    function i8() { return dv.getInt8(pos++); }
    function u8b() { return u8[pos++]; }
    function i16() { var v = dv.getInt16(pos, le); pos += 2; return v; }
    function u16() { var v = dv.getUint16(pos, le); pos += 2; return v; }
    function i32() { var v = dv.getInt32(pos, le); pos += 4; return v; }
    function i64() { var v = dv.getBigInt64(pos, le); pos += 8; return v; }
    function f32() { var v = dv.getFloat32(pos, le); pos += 4; return v; }
    function f64() { var v = dv.getFloat64(pos, le); pos += 8; return v; }
    function str() {
      var len = u16();
      var s = TEXT_DEC.decode(u8.subarray(pos, pos + len));
      pos += len;
      return s;
    }

    function readPayload(t) {
      switch (t) {
        case TAG.BYTE: return i8();
        case TAG.SHORT: return i16();
        case TAG.INT: return i32();
        case TAG.LONG: return i64();
        case TAG.FLOAT: return f32();
        case TAG.DOUBLE: return f64();
        case TAG.BYTE_ARRAY: {
          var len = i32();
          var arr = new Int8Array(len);
          for (var i = 0; i < len; i++) arr[i] = i8();
          return arr;
        }
        case TAG.STRING: return str();
        case TAG.LIST: {
          var elemType = u8b();
          var count = i32();
          var items = new Array(Math.max(0, count));
          for (var i = 0; i < count; i++) items[i] = readPayload(elemType);
          return { elem: elemType, items: items };
        }
        case TAG.COMPOUND: {
          var map = {};
          while (pos < u8.length) {
            var nt = u8b();
            if (nt === TAG.END) break;
            var key = str();
            map[key] = { t: nt, v: readPayload(nt) };
          }
          return map;
        }
        case TAG.INT_ARRAY: {
          var len = i32();
          var arr = new Int32Array(len);
          for (var i = 0; i < len; i++) arr[i] = i32();
          return arr;
        }
        case TAG.LONG_ARRAY: {
          var len = i32();
          var arr = new Array(len);
          for (var i = 0; i < len; i++) arr[i] = i64();
          return arr;
        }
        default:
          throw new Error('Unknown NBT tag type ' + t + ' at byte ' + pos);
      }
    }

    var rootType = u8b();
    if (rootType !== TAG.COMPOUND) throw new Error('Invalid NBT root tag: ' + rootType);
    var rootName = str();
    return { name: rootName, value: readPayload(TAG.COMPOUND), littleEndian: le };
  }

  function writeNbt(rootName, compoundObj, littleEndian) {
    var le = !!littleEndian;
    var chunks = [];
    var total = 0;

    function push(u8) {
      chunks.push(u8);
      total += u8.length;
    }
    function u8b(v) { push(new Uint8Array([v & 0xff])); }
    function i8(v) { var a = new Uint8Array(1); new DataView(a.buffer).setInt8(0, v); push(a); }
    function i16(v) { var a = new Uint8Array(2); new DataView(a.buffer).setInt16(0, v, le); push(a); }
    function u16(v) { var a = new Uint8Array(2); new DataView(a.buffer).setUint16(0, v & 0xffff, le); push(a); }
    function i32(v) { var a = new Uint8Array(4); new DataView(a.buffer).setInt32(0, v, le); push(a); }
    function i64(v) { var a = new Uint8Array(8); new DataView(a.buffer).setBigInt64(0, BigInt(v), le); push(a); }
    function f32(v) { var a = new Uint8Array(4); new DataView(a.buffer).setFloat32(0, v, le); push(a); }
    function f64(v) { var a = new Uint8Array(8); new DataView(a.buffer).setFloat64(0, v, le); push(a); }
    function str(s) {
      var b = TEXT_ENC.encode(String(s || ''));
      u16(b.length);
      push(b);
    }

    function writePayload(t, v) {
      switch (t) {
        case TAG.BYTE: i8(v); break;
        case TAG.SHORT: i16(v); break;
        case TAG.INT: i32(v); break;
        case TAG.LONG: i64(v); break;
        case TAG.FLOAT: f32(v); break;
        case TAG.DOUBLE: f64(v); break;
        case TAG.BYTE_ARRAY: {
          i32(v.length);
          var out = new Uint8Array(v.length);
          for (var i = 0; i < v.length; i++) out[i] = v[i] & 0xff;
          push(out);
          break;
        }
        case TAG.STRING: str(v); break;
        case TAG.LIST: {
          var elem = v.elem || 0;
          var items = v.items || [];
          u8b(elem);
          i32(items.length);
          for (var i = 0; i < items.length; i++) writePayload(elem, items[i]);
          break;
        }
        case TAG.COMPOUND: {
          var keys = Object.keys(v || {});
          for (var i = 0; i < keys.length; i++) {
            var k = keys[i];
            var entry = v[k];
            if (!entry) continue;
            u8b(entry.t);
            str(k);
            writePayload(entry.t, entry.v);
          }
          u8b(TAG.END);
          break;
        }
        case TAG.INT_ARRAY: {
          i32(v.length);
          for (var i = 0; i < v.length; i++) i32(v[i]);
          break;
        }
        case TAG.LONG_ARRAY: {
          i32(v.length);
          for (var i = 0; i < v.length; i++) i64(v[i]);
          break;
        }
        default:
          throw new Error('Cannot serialize NBT type ' + t);
      }
    }

    u8b(TAG.COMPOUND);
    str(rootName || '');
    writePayload(TAG.COMPOUND, compoundObj);

    var out = new Uint8Array(total);
    var off = 0;
    for (var i = 0; i < chunks.length; i++) {
      out.set(chunks[i], off);
      off += chunks[i].length;
    }
    return out;
  }

  function nbtVal(comp, key, def) {
    return comp && comp[key] ? comp[key].v : def;
  }

  function nbtList(comp, key) {
    var v = nbtVal(comp, key, null);
    return v && Array.isArray(v.items) ? v.items : [];
  }

  function nbtPlain(node) {
    if (!node || typeof node !== 'object') return node;
    if ('t' in node && 'v' in node) {
      if (node.t === TAG.COMPOUND) {
        var o = {};
        for (var k in node.v) o[k] = nbtPlain(node.v[k]);
        return o;
      }
      if (node.t === TAG.LIST) {
        return (node.v.items || []).map(function (it) {
          return node.v.elem === TAG.COMPOUND || node.v.elem === TAG.LIST ? nbtPlain({ t: node.v.elem, v: it }) : it;
        });
      }
      return node.v;
    }
    return node;
  }

  /* ------------------------------------------------------ Java -> Bedrock Map */

  var JAVA_TO_BEDROCK_NAME = {
    air: 'air',
    cave_air: 'air',
    void_air: 'air',
    cobweb: 'web',
    short_grass: 'short_grass',
    grass: 'short_grass',
    tall_grass: 'tall_grass',
    fern: 'fern',
    large_fern: 'large_fern',
    dead_bush: 'deadbush',
    lily_pad: 'waterlily',
    sugar_cane: 'reeds',
    snow_block: 'snow',
    snow: 'snow_layer',
    bricks: 'brick_block',
    nether_bricks: 'nether_brick',
    stone_bricks: 'stonebrick',
    mossy_stone_bricks: 'stonebrick',
    cracked_stone_bricks: 'stonebrick',
    chiseled_stone_bricks: 'stonebrick',
    end_stone_bricks: 'end_bricks',
    note_block: 'noteblock',
    powered_rail: 'golden_rail',
    magma_block: 'magma',
    slime_block: 'slime',
    melon: 'melon_block',
    jack_o_lantern: 'lit_pumpkin',
    spawner: 'mob_spawner',
    terracotta: 'hardened_clay',
    netherrack: 'netherrack',
    oak_leaves: 'oak_leaves',
    torch: 'torch',
    wall_torch: 'torch',
    soul_torch: 'soul_torch',
    soul_wall_torch: 'soul_torch',
    redstone_torch: 'redstone_torch',
    redstone_wall_torch: 'redstone_torch',
    powered_repeater: 'powered_repeater',
    unpowered_repeater: 'unpowered_repeater',
    repeater: 'unpowered_repeater',
    comparator: 'unpowered_comparator',
    smooth_stone_slab: 'smooth_stone_slab',
    infested_stone: 'monster_egg',
    moving_piston: 'piston_arm_collision',
    piston_head: 'piston_arm_collision',
    dandelion: 'yellow_flower',
    poppy: 'red_flower',
    waxed_copper_block: 'waxed_copper',
  };

  var LEGACY_IDS = {
    0: 'air', 1: 'stone', 2: 'grass_block', 3: 'dirt', 4: 'cobblestone', 5: 'oak_planks',
    6: 'oak_sapling', 7: 'bedrock', 8: 'water', 9: 'water', 10: 'lava', 11: 'lava',
    12: 'sand', 13: 'gravel', 14: 'gold_ore', 15: 'iron_ore', 16: 'coal_ore', 17: 'oak_log',
    18: 'oak_leaves', 19: 'sponge', 20: 'glass', 21: 'lapis_ore', 22: 'lapis_block',
    23: 'dispenser', 24: 'sandstone', 25: 'noteblock', 26: 'bed', 27: 'golden_rail',
    28: 'detector_rail', 29: 'sticky_piston', 30: 'web', 31: 'tallgrass', 32: 'deadbush',
    33: 'piston', 35: 'white_wool', 37: 'yellow_flower', 38: 'red_flower', 39: 'brown_mushroom',
    40: 'red_mushroom', 41: 'gold_block', 42: 'iron_block', 43: 'double_stone_slab',
    44: 'stone_slab', 45: 'brick_block', 46: 'tnt', 47: 'bookshelf', 48: 'mossy_cobblestone',
    49: 'obsidian', 50: 'torch', 51: 'fire', 52: 'mob_spawner', 53: 'oak_stairs',
    54: 'chest', 55: 'redstone_wire', 56: 'diamond_ore', 57: 'diamond_block', 58: 'crafting_table',
    59: 'wheat', 60: 'farmland', 61: 'furnace', 62: 'lit_furnace', 63: 'standing_sign',
    64: 'oak_door', 65: 'ladder', 66: 'rail', 67: 'stone_stairs', 68: 'wall_sign',
    69: 'lever', 70: 'stone_pressure_plate', 71: 'iron_door', 72: 'wooden_pressure_plate',
    73: 'redstone_ore', 75: 'unlit_redstone_torch', 76: 'redstone_torch', 77: 'stone_button',
    78: 'snow_layer', 79: 'ice', 80: 'snow', 81: 'cactus', 82: 'clay', 83: 'reeds',
    84: 'jukebox', 85: 'oak_fence', 86: 'pumpkin', 87: 'netherrack', 88: 'soul_sand',
    89: 'glowstone', 90: 'portal', 91: 'lit_pumpkin', 95: 'white_stained_glass',
    96: 'trapdoor', 98: 'stonebrick', 99: 'brown_mushroom_block', 100: 'red_mushroom_block',
    101: 'iron_bars', 102: 'glass_pane', 103: 'melon_block', 106: 'vine', 107: 'fence_gate',
    108: 'brick_stairs', 109: 'stone_brick_stairs', 110: 'mycelium', 111: 'waterlily',
    112: 'nether_brick', 113: 'nether_brick_fence', 114: 'nether_brick_stairs',
    116: 'enchanting_table', 117: 'brewing_stand', 118: 'cauldron', 120: 'end_portal_frame',
    121: 'end_stone', 122: 'dragon_egg', 123: 'redstone_lamp', 125: 'double_wooden_slab',
    126: 'wooden_slab', 128: 'sandstone_stairs', 129: 'emerald_ore', 130: 'ender_chest',
    131: 'tripwire_hook', 133: 'emerald_block', 134: 'spruce_stairs', 135: 'birch_stairs',
    136: 'jungle_stairs', 138: 'beacon', 139: 'cobblestone_wall', 143: 'wooden_button',
    145: 'anvil', 146: 'trapped_chest', 151: 'daylight_detector', 152: 'redstone_block',
    153: 'quartz_ore', 154: 'hopper', 155: 'quartz_block', 156: 'quartz_stairs',
    157: 'activator_rail', 158: 'dropper', 159: 'white_terracotta', 160: 'stained_glass_pane',
    162: 'acacia_log', 163: 'acacia_stairs', 164: 'dark_oak_stairs', 165: 'slime',
    166: 'barrier', 167: 'iron_trapdoor', 168: 'prismarine', 169: 'sea_lantern',
    170: 'hay_block', 171: 'carpet', 172: 'hardened_clay', 173: 'coal_block',
    174: 'packed_ice', 179: 'red_sandstone', 180: 'red_sandstone_stairs',
    198: 'end_rod', 199: 'chorus_plant', 200: 'chorus_flower', 201: 'purpur_block',
    202: 'purpur_pillar', 203: 'purpur_stairs', 206: 'end_bricks', 208: 'grass_path',
    212: 'frosted_ice', 213: 'magma', 214: 'nether_wart_block', 215: 'red_nether_brick',
    216: 'bone_block', 218: 'observer', 219: 'white_shulker_box', 251: 'white_concrete',
    252: 'white_concrete_powder',
  };

  function parseBlockString(spec) {
    var s = String(spec || '').trim();
    var br = s.indexOf('[');
    if (br === -1) return { name: s, props: {} };
    var name = s.slice(0, br);
    var inner = s.slice(br + 1, s.endsWith(']') ? -1 : s.length);
    var props = {};
    if (inner) {
      inner.split(',').forEach(function (part) {
        var eq = part.indexOf('=');
        if (eq > 0) props[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
      });
    }
    return { name: name, props: props };
  }

  function mapJavaBlock(rawName, rawProps) {
    var clean = String(rawName || 'air').replace(/^minecraft:/, '');
    var props = rawProps || {};
    var waterlogged = String(props.waterlogged || '') === 'true';

    if (clean === 'air' || clean === 'cave_air' || clean === 'void_air') {
      return { name: 'minecraft:air', states: {}, waterlogged: false, isAir: true };
    }

    var mapped = JAVA_TO_BEDROCK_NAME[clean] || clean;
    var states = {};

    if (props.axis && (props.axis === 'x' || props.axis === 'y' || props.axis === 'z')) {
      states.pillar_axis = { t: TAG.STRING, v: props.axis };
    }
    if (props.facing) {
      var f = String(props.facing);
      if (f === 'north' || f === 'south' || f === 'east' || f === 'west') {
        states['minecraft:cardinal_direction'] = { t: TAG.STRING, v: f };
      } else {
        var dirMap = { down: 0, up: 1, north: 2, south: 3, west: 4, east: 5 };
        if (dirMap[f] != null) states.facing_direction = { t: TAG.INT, v: dirMap[f] };
      }
    }
    if (props.half === 'top') {
      if (mapped.indexOf('_stairs') >= 0) states.upside_down_bit = { t: TAG.BYTE, v: 1 };
      else if (mapped.indexOf('_slab') >= 0) states['minecraft:vertical_half'] = { t: TAG.STRING, v: 'top' };
    }
    if (props.type === 'top' && mapped.indexOf('_slab') >= 0) {
      states['minecraft:vertical_half'] = { t: TAG.STRING, v: 'top' };
    }
    if (props.type === 'double' && mapped.indexOf('_slab') >= 0) {
      mapped = mapped.replace('_slab', '_double_slab');
    }
    if (props.open === 'true') {
      states.open_bit = { t: TAG.BYTE, v: 1 };
    }

    return {
      name: 'minecraft:' + mapped,
      states: states,
      waterlogged: waterlogged,
      isAir: false,
      renamedFrom: mapped !== clean ? clean : null,
    };
  }

  /* --------------------------------------------------------- Format Parsers */

  function makePaletteKey(name, states) {
    var keys = Object.keys(states || {}).sort();
    if (!keys.length) return name;
    return name + '|' + keys.map(function (k) { return k + '=' + states[k].v; }).join(',');
  }

  function parseMcstructure(nbtRoot, fileName) {
    var rootComp = nbtRoot.value;
    var size = nbtList(rootComp, 'size');
    var sx = size[0] | 0, sy = size[1] | 0, sz = size[2] | 0;
    var total = sx * sy * sz;
    if (total <= 0) throw new Error('Invalid .mcstructure dimensions.');

    var origin = nbtList(rootComp, 'structure_world_origin');
    var struct = nbtVal(rootComp, 'structure', {});
    var indicesOuter = nbtList(struct, 'block_indices');
    var layer0 = indicesOuter[0] && indicesOuter[0].items ? indicesOuter[0].items : [];
    var layer1 = indicesOuter[1] && indicesOuter[1].items ? indicesOuter[1].items : [];
    var palComp = nbtVal(struct, 'palette', {});
    var defPal = nbtVal(palComp, 'default', {});
    var rawPal = nbtList(defPal, 'block_palette');

    var palette = rawPal.map(function (entry) {
      return {
        name: nbtVal(entry, 'name', 'minecraft:air'),
        states: nbtVal(entry, 'states', {}),
        version: nbtVal(entry, 'version', 18168865),
      };
    });

    var airIndices = new Set();
    var waterIndices = new Set();
    for (var i = 0; i < palette.length; i++) {
      var n = String(palette[i].name || '').replace(/^minecraft:/, '');
      if (n === 'air') airIndices.add(i);
      if (n === 'water' || n === 'flowing_water') waterIndices.add(i);
    }

    var blocks = new Int32Array(total);
    var waterlogged = new Int8Array(total);
    for (var i = 0; i < total; i++) {
      var idx = i < layer0.length ? (layer0[i] | 0) : -1;
      blocks[i] = airIndices.has(idx) ? -1 : idx;
      var wIdx = i < layer1.length ? (layer1[i] | 0) : -1;
      if (wIdx >= 0 && waterIndices.has(wIdx)) waterlogged[i] = 1;
    }

    return {
      name: fileName.replace(/\.(mcstructure|nbt)$/i, '') || 'structure',
      sourceFormat: 'mcstructure',
      size: [sx, sy, sz],
      origin: [origin[0] | 0, origin[1] | 0, origin[2] | 0],
      palette: palette,
      blocks: blocks,
      waterlogged: waterlogged,
      warnings: [],
    };
  }

  function unpackLitematicLongs(longArr, totalBlocks, bits, isModern) {
    var mask = (1n << BigInt(bits)) - 1n;
    var bBits = BigInt(bits);
    var out = new Int32Array(totalBlocks);

    if (isModern) {
      var perLong = Math.floor(64 / bits);
      for (var i = 0; i < totalBlocks; i++) {
        var longIdx = Math.floor(i / perLong);
        var bitOff = BigInt((i % perLong) * bits);
        var val = BigInt.asUintN(64, BigInt(longArr[longIdx] || 0n));
        out[i] = Number((val >> bitOff) & mask);
      }
      return out;
    }

    for (var i = 0; i < totalBlocks; i++) {
      var startBit = i * bits;
      var startLong = Math.floor(startBit / 64);
      var startOff = BigInt(startBit % 64);
      var v0 = BigInt.asUintN(64, BigInt(longArr[startLong] || 0n));
      var val;
      if (startOff + bBits <= 64n) {
        val = (v0 >> startOff) & mask;
      } else {
        var endOff = 64n - startOff;
        var v1 = BigInt.asUintN(64, BigInt(longArr[startLong + 1] || 0n));
        val = ((v0 >> startOff) | (v1 << endOff)) & mask;
      }
      out[i] = Number(val);
    }
    return out;
  }

  function parseLitematic(nbtRoot, fileName) {
    var rootComp = nbtRoot.value;
    var meta = nbtVal(rootComp, 'Metadata', {});
    var title = nbtVal(meta, 'Name', '') || fileName.replace(/\.litematic$/i, '');
    var version = nbtVal(rootComp, 'Version', 5);
    var subVersion = nbtVal(rootComp, 'SubVersion', 0);
    var isModern = version >= 5 && !(version === 5 && subVersion === 0 && false);
    var regions = nbtVal(rootComp, 'Regions', {});
    var regionNames = Object.keys(regions);
    if (!regionNames.length) throw new Error('No regions found in .litematic file.');

    var parsedRegions = [];
    var minX = Infinity, minY = Infinity, minZ = Infinity;
    var maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

    for (var r = 0; r < regionNames.length; r++) {
      var reg = regions[regionNames[r]].v;
      var pos = nbtVal(reg, 'Position', {});
      var sz = nbtVal(reg, 'Size', {});
      var px = nbtVal(pos, 'x', 0), py = nbtVal(pos, 'y', 0), pz = nbtVal(pos, 'z', 0);
      var rx = nbtVal(sz, 'x', 0), ry = nbtVal(sz, 'y', 0), rz = nbtVal(sz, 'z', 0);
      var ax = Math.abs(rx), ay = Math.abs(ry), az = Math.abs(rz);
      var sx0 = rx < 0 ? px + rx + 1 : px;
      var sy0 = ry < 0 ? py + ry + 1 : py;
      var sz0 = rz < 0 ? pz + rz + 1 : pz;

      if (sx0 < minX) minX = sx0;
      if (sy0 < minY) minY = sy0;
      if (sz0 < minZ) minZ = sz0;
      if (sx0 + ax > maxX) maxX = sx0 + ax;
      if (sy0 + ay > maxY) maxY = sy0 + ay;
      if (sz0 + az > maxZ) maxZ = sz0 + az;

      var rawPal = nbtList(reg, 'BlockStatePalette');
      var longArr = nbtVal(reg, 'BlockStates', []);
      var bits = Math.max(2, Math.ceil(Math.log2(Math.max(2, rawPal.length))));
      var totalReg = ax * ay * az;
      // Check whether packed non-spanning or spanning
      var expectedModern = Math.ceil(totalReg / Math.floor(64 / bits));
      var useModern = longArr.length === expectedModern ? true : (version >= 5 && longArr.length >= expectedModern);
      var indices = unpackLitematicLongs(longArr, totalReg, bits, useModern);

      parsedRegions.push({
        ox: sx0, oy: sy0, oz: sz0,
        ax: ax, ay: ay, az: az,
        rawPal: rawPal,
        indices: indices,
      });
    }

    var sx = Math.max(1, maxX - minX);
    var sy = Math.max(1, maxY - minY);
    var sz = Math.max(1, maxZ - minZ);
    var total = sx * sy * sz;
    var blocks = new Int32Array(total).fill(-1);
    var waterlogged = new Int8Array(total);
    var palette = [];
    var palLookup = new Map();
    var warningSet = new Set();

    function getPalIdx(mapped) {
      var k = makePaletteKey(mapped.name, mapped.states);
      if (palLookup.has(k)) return palLookup.get(k);
      var id = palette.length;
      palette.push({ name: mapped.name, states: mapped.states, version: 18168865 });
      palLookup.set(k, id);
      return id;
    }

    for (var r = 0; r < parsedRegions.length; r++) {
      var pr = parsedRegions[r];
      var regMapped = pr.rawPal.map(function (entry) {
        var jName = nbtVal(entry, 'Name', 'minecraft:air');
        var jPropsRaw = nbtVal(entry, 'Properties', {});
        var jProps = {};
        for (var k in jPropsRaw) jProps[k] = nbtVal(jPropsRaw, k, '');
        var res = mapJavaBlock(jName, jProps);
        if (res.renamedFrom) warningSet.add(res.renamedFrom + ' -> ' + res.name.replace('minecraft:', ''));
        return res;
      });

      for (var y = 0; y < pr.ay; y++) {
        for (var z = 0; z < pr.az; z++) {
          for (var x = 0; x < pr.ax; x++) {
            var rIdx = (y * pr.az + z) * pr.ax + x;
            var pIdx = pr.indices[rIdx];
            var mapped = regMapped[pIdx];
            if (!mapped || mapped.isAir) continue;
            var wx = (pr.ox + x) - minX;
            var wy = (pr.oy + y) - minY;
            var wz = (pr.oz + z) - minZ;
            var outIdx = (wx * sy + wy) * sz + wz;
            blocks[outIdx] = getPalIdx(mapped);
            if (mapped.waterlogged) waterlogged[outIdx] = 1;
          }
        }
      }
    }

    return {
      name: title,
      sourceFormat: 'litematic',
      size: [sx, sy, sz],
      origin: [0, 0, 0],
      palette: palette,
      blocks: blocks,
      waterlogged: waterlogged,
      warnings: Array.from(warningSet),
    };
  }

  function parseSpongeSchem(nbtRoot, fileName) {
    var rootComp = nbtRoot.value;
    var schematicComp = rootComp.Schematic ? rootComp.Schematic.v : rootComp;
    var sx = nbtVal(schematicComp, 'Width', 0) | 0;
    var sy = nbtVal(schematicComp, 'Height', 0) | 0;
    var sz = nbtVal(schematicComp, 'Length', 0) | 0;
    if (sx <= 0 || sy <= 0 || sz <= 0) throw new Error('Invalid .schem dimensions.');

    var blocksContainer = nbtVal(schematicComp, 'Blocks', null);
    var rawPalette = blocksContainer ? nbtVal(blocksContainer, 'Palette', {}) : nbtVal(schematicComp, 'Palette', {});
    var blockData = blocksContainer ? nbtVal(blocksContainer, 'Data', new Int8Array(0)) : nbtVal(schematicComp, 'BlockData', new Int8Array(0));

    var idToMapped = {};
    var warningSet = new Set();
    var palette = [];
    var palLookup = new Map();

    function getPalIdx(mapped) {
      var k = makePaletteKey(mapped.name, mapped.states);
      if (palLookup.has(k)) return palLookup.get(k);
      var id = palette.length;
      palette.push({ name: mapped.name, states: mapped.states, version: 18168865 });
      palLookup.set(k, id);
      return id;
    }

    for (var spec in rawPalette) {
      var rawId = rawPalette[spec].v | 0;
      var parsed = parseBlockString(spec);
      var res = mapJavaBlock(parsed.name, parsed.props);
      if (res.renamedFrom) warningSet.add(res.renamedFrom + ' -> ' + res.name.replace('minecraft:', ''));
      idToMapped[rawId] = res;
    }

    var total = sx * sy * sz;
    var blocks = new Int32Array(total).fill(-1);
    var waterlogged = new Int8Array(total);
    var p = 0;
    var count = 0;
    while (p < blockData.length && count < total) {
      var value = 0;
      var shift = 0;
      while (true) {
        var b = blockData[p++] & 0xff;
        value |= (b & 0x7f) << shift;
        if ((b & 0x80) === 0) break;
        shift += 7;
      }
      var y = Math.floor(count / (sx * sz));
      var rem = count % (sx * sz);
      var z = Math.floor(rem / sx);
      var x = rem % sx;
      var mapped = idToMapped[value];
      if (mapped && !mapped.isAir) {
        var outIdx = (x * sy + y) * sz + z;
        blocks[outIdx] = getPalIdx(mapped);
        if (mapped.waterlogged) waterlogged[outIdx] = 1;
      }
      count++;
    }

    return {
      name: fileName.replace(/\.schem$/i, ''),
      sourceFormat: 'schem',
      size: [sx, sy, sz],
      origin: [0, 0, 0],
      palette: palette,
      blocks: blocks,
      waterlogged: waterlogged,
      warnings: Array.from(warningSet),
    };
  }

  function parseLegacySchematic(nbtRoot, fileName) {
    var rootComp = nbtRoot.value;
    var sx = nbtVal(rootComp, 'Width', 0) | 0;
    var sy = nbtVal(rootComp, 'Height', 0) | 0;
    var sz = nbtVal(rootComp, 'Length', 0) | 0;
    var rawBlocks = nbtVal(rootComp, 'Blocks', new Int8Array(0));
    var addBlocks = nbtVal(rootComp, 'AddBlocks', null);
    if (sx <= 0 || sy <= 0 || sz <= 0) throw new Error('Invalid .schematic dimensions.');

    var total = sx * sy * sz;
    var blocks = new Int32Array(total).fill(-1);
    var waterlogged = new Int8Array(total);
    var palette = [];
    var palLookup = new Map();
    var warningSet = new Set();

    function getPalIdx(name) {
      if (palLookup.has(name)) return palLookup.get(name);
      var id = palette.length;
      palette.push({ name: name, states: {}, version: 18168865 });
      palLookup.set(name, id);
      return id;
    }

    for (var i = 0; i < total && i < rawBlocks.length; i++) {
      var id = rawBlocks[i] & 0xff;
      if (addBlocks) {
        var addByte = addBlocks[i >> 1] & 0xff;
        var extra = (i & 1) === 0 ? (addByte & 0x0f) : ((addByte >> 4) & 0x0f);
        id |= extra << 8;
      }
      if (id === 0) continue;
      var bName = LEGACY_IDS[id];
      if (!bName) {
        warningSet.add('Legacy ID #' + id + ' -> stone');
        bName = 'stone';
      }
      var y = Math.floor(i / (sx * sz));
      var rem = i % (sx * sz);
      var z = Math.floor(rem / sx);
      var x = rem % sx;
      var outIdx = (x * sy + y) * sz + z;
      blocks[outIdx] = getPalIdx('minecraft:' + bName);
    }

    return {
      name: fileName.replace(/\.schematic$/i, ''),
      sourceFormat: 'schematic',
      size: [sx, sy, sz],
      origin: [0, 0, 0],
      palette: palette,
      blocks: blocks,
      waterlogged: waterlogged,
      warnings: Array.from(warningSet),
    };
  }

  function parseJavaStructureNbt(nbtRoot, fileName) {
    var rootComp = nbtRoot.value;
    var size = nbtList(rootComp, 'size');
    var sx = size[0] | 0, sy = size[1] | 0, sz = size[2] | 0;
    if (sx <= 0 || sy <= 0 || sz <= 0) throw new Error('Invalid .nbt structure dimensions.');

    var rawPal = nbtList(rootComp, 'palette');
    var rawBlocks = nbtList(rootComp, 'blocks');
    var warningSet = new Set();
    var palette = [];
    var palLookup = new Map();

    function getPalIdx(mapped) {
      var k = makePaletteKey(mapped.name, mapped.states);
      if (palLookup.has(k)) return palLookup.get(k);
      var id = palette.length;
      palette.push({ name: mapped.name, states: mapped.states, version: 18168865 });
      palLookup.set(k, id);
      return id;
    }

    var mappedPal = rawPal.map(function (entry) {
      var jName = nbtVal(entry, 'Name', 'minecraft:air');
      var jPropsRaw = nbtVal(entry, 'Properties', {});
      var jProps = {};
      for (var k in jPropsRaw) jProps[k] = nbtVal(jPropsRaw, k, '');
      var res = mapJavaBlock(jName, jProps);
      if (res.renamedFrom) warningSet.add(res.renamedFrom + ' -> ' + res.name.replace('minecraft:', ''));
      return res;
    });

    var total = sx * sy * sz;
    var blocks = new Int32Array(total).fill(-1);
    var waterlogged = new Int8Array(total);
    for (var i = 0; i < rawBlocks.length; i++) {
      var blk = rawBlocks[i];
      var pos = nbtList(blk, 'pos');
      var st = nbtVal(blk, 'state', 0) | 0;
      var mapped = mappedPal[st];
      if (!mapped || mapped.isAir) continue;
      var x = pos[0] | 0, y = pos[1] | 0, z = pos[2] | 0;
      if (x < 0 || x >= sx || y < 0 || y >= sy || z < 0 || z >= sz) continue;
      var outIdx = (x * sy + y) * sz + z;
      blocks[outIdx] = getPalIdx(mapped);
      if (mapped.waterlogged) waterlogged[outIdx] = 1;
    }

    return {
      name: fileName.replace(/\.nbt$/i, ''),
      sourceFormat: 'nbt',
      size: [sx, sy, sz],
      origin: [0, 0, 0],
      palette: palette,
      blocks: blocks,
      waterlogged: waterlogged,
      warnings: Array.from(warningSet),
    };
  }

  async function parseStructureFile(input, fileName) {
    var rawBytes = input instanceof Uint8Array
      ? input
      : input instanceof ArrayBuffer
        ? new Uint8Array(input)
        : new Uint8Array(await input.arrayBuffer());
    var bytes = await maybeDecompress(rawBytes);
    var ext = String(fileName || '').toLowerCase().split('.').pop();

    // Try little-endian first for .mcstructure
    if (ext === 'mcstructure') {
      var nbtLe = readNbt(bytes, true);
      return parseMcstructure(nbtLe, fileName || 'structure.mcstructure');
    }

    var nbtBe;
    try {
      nbtBe = readNbt(bytes, false);
    } catch (errBe) {
      // Fallback: maybe user uploaded an .mcstructure renamed as .nbt
      var nbtFallback = readNbt(bytes, true);
      if (nbtFallback.value && nbtFallback.value.structure) {
        return parseMcstructure(nbtFallback, fileName || 'structure.mcstructure');
      }
      throw errBe;
    }

    var v = nbtBe.value;
    if (v.Regions) return parseLitematic(nbtBe, fileName || 'build.litematic');
    if (v.Schematic || (v.Palette && v.BlockData) || (v.Blocks && v.Blocks.t === TAG.COMPOUND)) {
      return parseSpongeSchem(nbtBe, fileName || 'build.schem');
    }
    if (v.Blocks && v.Blocks.t === TAG.BYTE_ARRAY) {
      return parseLegacySchematic(nbtBe, fileName || 'build.schematic');
    }
    if (v.palette && v.blocks && v.size) {
      return parseJavaStructureNbt(nbtBe, fileName || 'build.nbt');
    }
    if (v.structure && v.size) {
      return parseMcstructure(nbtBe, fileName || 'build.mcstructure');
    }

    throw new Error('Unrecognized structure format. Supported: .mcstructure, .litematic, .schem, .schematic, .nbt');
  }

  /* --------------------------------------------------- Model Transform & Stats */

  function rotateModel(model, turns90) {
    var turns = ((turns90 % 4) + 4) % 4;
    if (turns === 0) return model;
    var sx = model.size[0], sy = model.size[1], sz = model.size[2];
    var nx = (turns % 2 === 1) ? sz : sx;
    var nz = (turns % 2 === 1) ? sx : sz;
    var outBlocks = new Int32Array(nx * sy * nz).fill(-1);
    var outWater = new Int8Array(nx * sy * nz);

    for (var x = 0; x < sx; x++) {
      for (var y = 0; y < sy; y++) {
        for (var z = 0; z < sz; z++) {
          var src = (x * sy + y) * sz + z;
          var rx = x, rz = z;
          if (turns === 1) { rx = sz - 1 - z; rz = x; }
          else if (turns === 2) { rx = sx - 1 - x; rz = sz - 1 - z; }
          else if (turns === 3) { rx = z; rz = sx - 1 - x; }
          var dst = (rx * sy + y) * nz + rz;
          outBlocks[dst] = model.blocks[src];
          outWater[dst] = model.waterlogged[src];
        }
      }
    }

    return Object.assign({}, model, {
      size: [nx, sy, nz],
      blocks: outBlocks,
      waterlogged: outWater,
    });
  }

  function computeMaterials(model) {
    var counts = new Map();
    var totalBlocks = 0;
    for (var i = 0; i < model.blocks.length; i++) {
      var pIdx = model.blocks[i];
      if (pIdx < 0) continue;
      var entry = model.palette[pIdx];
      if (!entry) continue;
      var name = String(entry.name || 'minecraft:air').replace(/^minecraft:/, '');
      if (name === 'air') continue;
      totalBlocks++;
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    var list = [];
    counts.forEach(function (count, name) {
      list.push({
        name: name,
        count: count,
        stacks: Math.floor(count / 64),
        remainder: count % 64,
        shulkers: +(count / 1728).toFixed(2),
      });
    });
    list.sort(function (a, b) { return b.count - a.count; });
    return { totalBlocks: totalBlocks, uniqueCount: list.length, list: list };
  }

  /* --------------------------------------------------- .mcstructure Serializer */

  function writeMcstructure(model, options) {
    var opts = options || {};
    var ver = opts.blockVersion || 18168865;
    var sx = model.size[0], sy = model.size[1], sz = model.size[2];
    var total = sx * sy * sz;

    var palList = model.palette.map(function (entry) {
      return {
        name: { t: TAG.STRING, v: entry.name.indexOf(':') >= 0 ? entry.name : 'minecraft:' + entry.name },
        states: { t: TAG.COMPOUND, v: entry.states || {} },
        version: { t: TAG.INT, v: ver },
      };
    });

    var hasWater = false;
    for (var i = 0; i < total; i++) {
      if (model.waterlogged && model.waterlogged[i]) { hasWater = true; break; }
    }
    var waterPalIdx = -1;
    if (hasWater) {
      waterPalIdx = palList.length;
      palList.push({
        name: { t: TAG.STRING, v: 'minecraft:water' },
        states: { t: TAG.COMPOUND, v: { liquid_depth: { t: TAG.INT, v: 0 } } },
        version: { t: TAG.INT, v: ver },
      });
    }

    var layer0 = new Array(total);
    var layer1 = new Array(total);
    for (var i = 0; i < total; i++) {
      layer0[i] = model.blocks[i] >= 0 ? model.blocks[i] : -1;
      layer1[i] = (hasWater && model.waterlogged[i]) ? waterPalIdx : -1;
    }

    var rootComp = {
      format_version: { t: TAG.INT, v: 1 },
      size: { t: TAG.LIST, v: { elem: TAG.INT, items: [sx, sy, sz] } },
      structure: {
        t: TAG.COMPOUND,
        v: {
          block_indices: {
            t: TAG.LIST,
            v: {
              elem: TAG.LIST,
              items: [
                { elem: TAG.INT, items: layer0 },
                { elem: TAG.INT, items: layer1 },
              ],
            },
          },
          entities: { t: TAG.LIST, v: { elem: TAG.COMPOUND, items: [] } },
          palette: {
            t: TAG.COMPOUND,
            v: {
              default: {
                t: TAG.COMPOUND,
                v: {
                  block_palette: { t: TAG.LIST, v: { elem: TAG.COMPOUND, items: palList } },
                  block_position_data: { t: TAG.COMPOUND, v: {} },
                },
              },
            },
          },
        },
      },
      structure_world_origin: { t: TAG.LIST, v: { elem: TAG.INT, items: model.origin || [0, 0, 0] } },
    };

    return writeNbt('', rootComp, true);
  }

  /* ---------------------------------------- Option A Hybrid Texture Atlas */

  var _atlasCache = null;
  var _baseAnimCache = null;

  async function loadHoloAssets() {
    if (!_atlasCache) {
      var metaResp = await fetch('/assets/mc/holo-atlas.json');
      var meta = await metaResp.json();
      var img = await new Promise(function (resolve, reject) {
        var el = new Image();
        el.onload = function () { resolve(el); };
        el.onerror = reject;
        el.src = '/assets/mc/holo-atlas.png';
      });
      var c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      var ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      _atlasCache = { meta: meta, canvas: c, ctx: ctx };
    }
    if (!_baseAnimCache) {
      var animResp = await fetch('/assets/data/holo/armor_stand.animation.json');
      _baseAnimCache = await animResp.json();
    }
    return { atlas: _atlasCache, baseAnim: _baseAnimCache };
  }

  var ATLAS_ALIASES = {
    brick_block: 'bricks',
    nether_brick: 'nether_bricks',
    stonebrick: 'stone_bricks',
    end_bricks: 'end_stone_bricks',
    noteblock: 'note_block',
    golden_rail: 'powered_rail',
    magma: 'magma_block',
    slime: 'slime_block',
    reeds: 'sugar_cane',
    melon_block: 'melon',
    lit_pumpkin: 'jack_o_lantern',
    hardened_clay: 'terracotta',
    snow: 'snow_block',
    snow_layer: 'snow',
    web: 'cobweb',
    waterlily: 'waterlily',
    deadbush: 'dead_bush',
    yellow_flower: 'dandelion',
    red_flower: 'poppy',
    waxed_copper: 'copper_block',
    short_grass: 'tallgrass',
  };

  var _remoteTexCache = new Map();

  async function fetchRemoteBedrockTex(blockName) {
    if (_remoteTexCache.has(blockName)) return _remoteTexCache.get(blockName);
    var url = 'https://raw.githubusercontent.com/Mojang/bedrock-samples/main/resource_pack/textures/blocks/' + encodeURIComponent(blockName) + '.png';
    try {
      var resp = await fetch(url, { mode: 'cors' });
      if (!resp.ok) { _remoteTexCache.set(blockName, null); return null; }
      var blob = await resp.blob();
      var bmp = await createImageBitmap(blob);
      var c = document.createElement('canvas');
      c.width = 16; c.height = 16;
      c.getContext('2d').drawImage(bmp, 0, 0, 16, 16, 0, 0, 16, 16);
      _remoteTexCache.set(blockName, c);
      return c;
    } catch (e) {
      _remoteTexCache.set(blockName, null);
      return null;
    }
  }

  function synthFallbackTile(blockName) {
    var c = document.createElement('canvas');
    c.width = 16; c.height = 16;
    var g = c.getContext('2d');
    var h = 2166136261;
    for (var i = 0; i < blockName.length; i++) {
      h ^= blockName.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    var r = 80 + ((h >>> 0) % 140);
    var gr = 80 + ((h >>> 8) % 140);
    var b = 80 + ((h >>> 16) % 140);
    if (blockName.indexOf('ice') >= 0 || blockName.indexOf('crystal') >= 0) { r = 135; gr = 206; b = 250; }
    else if (blockName.indexOf('sulfur') >= 0) { r = 225; gr = 205; b = 70; }
    else if (blockName.indexOf('cinnabar') >= 0) { r = 190; gr = 65; b = 55; }
    else if (blockName.indexOf('calcite') >= 0 || blockName.indexOf('snow') >= 0) { r = 232; gr = 234; b = 236; }
    else if (blockName.indexOf('poplar') >= 0) { r = 205; gr = 165; b = 105; }
    g.fillStyle = 'rgb(' + r + ',' + gr + ',' + b + ')';
    g.fillRect(0, 0, 16, 16);
    g.strokeStyle = 'rgba(0,0,0,0.22)';
    g.strokeRect(0.5, 0.5, 15, 15);
    return c;
  }

  function getAtlasTileCoords(meta, tileIndex) {
    var col = tileIndex % meta.cols;
    var row = Math.floor(tileIndex / meta.cols);
    return { sx: col * meta.tileSize, sy: row * meta.tileSize };
  }

  function resolveAtlasFaces(meta, blockName) {
    var clean = String(blockName || '').replace(/^minecraft:/, '');
    var candidates = [clean, ATLAS_ALIASES[clean], clean.replace(/^waxed_/, ''), clean.replace(/_(stairs|slab|wall)$/, '')];
    for (var i = 0; i < candidates.length; i++) {
      var c = candidates[i];
      if (!c) continue;
      if (meta.blocks[c] !== undefined) return meta.blocks[c];
      if (meta.textures[c] !== undefined) return meta.textures[c];
    }
    return null;
  }

  function makePackIconPng(title) {
    var c = document.createElement('canvas');
    c.width = 128; c.height = 128;
    var g = c.getContext('2d');
    var grad = g.createLinearGradient(0, 0, 128, 128);
    grad.addColorStop(0, '#0f172a');
    grad.addColorStop(1, '#1e293b');
    g.fillStyle = grad;
    g.fillRect(0, 0, 128, 128);
    g.strokeStyle = '#38bdf8';
    g.lineWidth = 4;
    g.strokeRect(6, 6, 116, 116);
    // Isometric cube mark
    g.fillStyle = '#38bdf8';
    g.beginPath(); g.moveTo(64, 24); g.lineTo(98, 42); g.lineTo(64, 60); g.lineTo(30, 42); g.closePath(); g.fill();
    g.fillStyle = '#0284c7';
    g.beginPath(); g.moveTo(30, 42); g.lineTo(64, 60); g.lineTo(64, 98); g.lineTo(30, 80); g.closePath(); g.fill();
    g.fillStyle = '#0369a1';
    g.beginPath(); g.moveTo(98, 42); g.lineTo(98, 80); g.lineTo(64, 98); g.lineTo(64, 60); g.closePath(); g.fill();
    return new Promise(function (resolve) { c.toBlob(resolve, 'image/png'); });
  }

  function makeUuid() {
    if (root.crypto && typeof root.crypto.randomUUID === 'function') return root.crypto.randomUUID();
    var b = new Uint8Array(16);
    root.crypto.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    var h = Array.from(b, function (x) { return x.toString(16).padStart(2, '0'); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }

  /* ------------------------------------ Clean-Room Armor-Stand Hologram Pack */

  async function buildHologramMcpack(model, options) {
    if (!root.JSZip) throw new Error('JSZip is required to build .mcpack.');
    var opts = options || {};
    var packName = opts.packName || (model.name + ' Hologram');
    var modelSlug = String(opts.modelName || model.name || 'build')
      .toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32) || 'build';
    var nameTag = opts.nameTag || ''; // empty = applies to ALL unnamed armor stands
    var opacity = typeof opts.opacity === 'number' ? Math.max(0.15, Math.min(1, opts.opacity)) : 0.65;
    var offsetX = Number(opts.offsetX || 0);
    var offsetY = Number(opts.offsetY || 0);
    var offsetZ = Number(opts.offsetZ || 0);
    var showAllLayersOnly = !!opts.allLayersOnly;

    var loaded = await loadHoloAssets();
    var atlas = loaded.atlas;
    var baseAnim = JSON.parse(JSON.stringify(loaded.baseAnim));

    var sx = model.size[0], sy = model.size[1], sz = model.size[2];
    var centerOffsetX = -Math.floor(sx / 2) + offsetX;
    var centerOffsetZ = -Math.floor(sz / 2) + offsetZ;

    // Collect unique blocks and build packed structure texture strip
    var mats = computeMaterials(model);
    var tileOrder = [];
    var tileMap = new Map(); // blockName -> { up, down, side } tile slot index

    function addTileSlot(key, drawFn) {
      if (tileMap.has(key)) return tileMap.get(key);
      var slot = tileOrder.length;
      tileOrder.push(drawFn);
      tileMap.set(key, slot);
      return slot;
    }

    var blockFaceSlots = new Map();
    for (var i = 0; i < mats.list.length; i++) {
      var bname = mats.list[i].name;
      var entry = resolveAtlasFaces(atlas.meta, bname);
      if (typeof entry === 'number') {
        var s = addTileSlot('idx:' + entry, (function (idx) {
          return function (ctx, dx, dy) {
            var c = getAtlasTileCoords(atlas.meta, idx);
            ctx.drawImage(atlas.canvas, c.sx, c.sy, 16, 16, dx, dy, 16, 16);
          };
        })(entry));
        blockFaceSlots.set(bname, { up: s, down: s, side: s });
      } else if (entry && typeof entry === 'object') {
        var upIdx = entry.up != null ? entry.up : (entry.side != null ? entry.side : entry.north);
        var downIdx = entry.down != null ? entry.down : upIdx;
        var sideIdx = entry.side != null ? entry.side : (entry.north != null ? entry.north : upIdx);
        var makeDraw = function (idx) {
          return function (ctx, dx, dy) {
            var c = getAtlasTileCoords(atlas.meta, idx);
            ctx.drawImage(atlas.canvas, c.sx, c.sy, 16, 16, dx, dy, 16, 16);
          };
        };
        blockFaceSlots.set(bname, {
          up: addTileSlot('idx:' + upIdx, makeDraw(upIdx)),
          down: addTileSlot('idx:' + downIdx, makeDraw(downIdx)),
          side: addTileSlot('idx:' + sideIdx, makeDraw(sideIdx)),
        });
      } else {
        var remote = opts.allowRemoteTextures !== false ? await fetchRemoteBedrockTex(bname) : null;
        var tileCanvas = remote || synthFallbackTile(bname);
        var s = addTileSlot('custom:' + bname, (function (tc) {
          return function (ctx, dx, dy) { ctx.drawImage(tc, 0, 0, 16, 16, dx, dy, 16, 16); };
        })(tileCanvas));
        blockFaceSlots.set(bname, { up: s, down: s, side: s });
      }
    }

    if (tileOrder.length === 0) {
      addTileSlot('empty', function (ctx, dx, dy) {
        ctx.fillStyle = 'rgba(56,189,248,0.5)';
        ctx.fillRect(dx, dy, 16, 16);
      });
    }

    // Build texture image (width = 16, height = tileOrder.length * 16)
    var texCanvas = document.createElement('canvas');
    texCanvas.width = 16;
    texCanvas.height = tileOrder.length * 16;
    var texCtx = texCanvas.getContext('2d');
    texCtx.globalAlpha = opacity;
    for (var t = 0; t < tileOrder.length; t++) {
      tileOrder[t](texCtx, 0, t * 16);
    }
    var texBlob = await new Promise(function (resolve) { texCanvas.toBlob(resolve, 'image/png'); });

    // Build bones per Y-layer (with hidden interior culling for large builds!)
    var layerBones = [];
    var layerMap = new Map();
    function idxAt(x, y, z) {
      if (x < 0 || x >= sx || y < 0 || y >= sy || z < 0 || z >= sz) return -1;
      return model.blocks[(x * sy + y) * sz + z];
    }

    for (var y = 0; y < sy; y++) {
      var cubes = [];
      for (var x = 0; x < sx; x++) {
        for (var z = 0; z < sz; z++) {
          var pIdx = idxAt(x, y, z);
          if (pIdx < 0) continue;
          // Cull completely enclosed solid neighbors so Bedrock renders smoothly
          if (
            idxAt(x + 1, y, z) >= 0 && idxAt(x - 1, y, z) >= 0 &&
            idxAt(x, y + 1, z) >= 0 && idxAt(x, y - 1, z) >= 0 &&
            idxAt(x, y, z + 1) >= 0 && idxAt(x, y, z - 1) >= 0
          ) {
            continue;
          }
          var bname = String(model.palette[pIdx].name || '').replace(/^minecraft:/, '');
          var slots = blockFaceSlots.get(bname) || { up: 0, down: 0, side: 0 };
          var gx = -(x + centerOffsetX + 0.5);
          var gy = y + offsetY;
          var gz = (z + centerOffsetZ) - 0.5;
          var uvUp = [0, slots.up * 16];
          var uvDown = [0, slots.down * 16];
          var uvSide = [0, slots.side * 16];
          cubes.push({
            origin: [gx, gy, gz],
            size: [1, 1, 1],
            inflate: -0.02,
            uv: {
              north: { uv: uvSide, uv_size: [16, 16] },
              east: { uv: uvSide, uv_size: [16, 16] },
              south: { uv: uvSide, uv_size: [16, 16] },
              west: { uv: uvSide, uv_size: [16, 16] },
              up: { uv: uvUp, uv_size: [16, 16] },
              down: { uv: uvDown, uv_size: [16, 16] },
            },
          });
        }
      }
      if (cubes.length) {
        var modLayer = showAllLayersOnly ? 0 : (y % 12);
        var boneName = 'layer_' + modLayer;
        if (!layerMap.has(boneName)) {
          var bone = { name: boneName, parent: 'ghost_blocks', pivot: [0, 0, 0], cubes: [] };
          layerMap.set(boneName, bone);
          layerBones.push(bone);
        }
        var targetBone = layerMap.get(boneName);
        for (var c = 0; c < cubes.length; c++) targetBone.cubes.push(cubes[c]);
      }
    }

    var geoJson = {
      format_version: '1.16.0',
      'minecraft:geometry': [
        {
          description: {
            identifier: 'geometry.armor_stand.ghost_blocks_' + modelSlug,
            texture_width: 16,
            texture_height: tileOrder.length * 16,
            visible_bounds_width: 5120,
            visible_bounds_height: 5120,
            visible_bounds_offset: [0, 1.5, 0],
          },
          bones: [{ name: 'ghost_blocks', pivot: [0, 0, 0] }].concat(layerBones),
        },
      ],
    };

    // Pose-controlled animations: Pose 0 = All layers full scale (16), Poses 1..12 = layer highlight!
    var poses = [
      'animation.armor_stand.default_pose',
      'animation.armor_stand.no_pose',
      'animation.armor_stand.solemn_pose',
      'animation.armor_stand.athena_pose',
      'animation.armor_stand.brandish_pose',
      'animation.armor_stand.honor_pose',
      'animation.armor_stand.entertain_pose',
      'animation.armor_stand.salute_pose',
      'animation.armor_stand.riposte_pose',
      'animation.armor_stand.zombie_pose',
      'animation.armor_stand.cancan_a_pose',
      'animation.armor_stand.cancan_b_pose',
      'animation.armor_stand.hero_pose',
    ];
    for (var l = 0; l < 12; l++) {
      var lName = 'layer_' + l;
      if (!layerMap.has(lName)) continue;
      if (!baseAnim.animations[poses[0]].bones) baseAnim.animations[poses[0]].bones = {};
      baseAnim.animations[poses[0]].bones[lName] = { scale: 16 };
      for (var p = 1; p < poses.length; p++) {
        if (!baseAnim.animations[poses[p]].bones) baseAnim.animations[poses[p]].bones = {};
        baseAnim.animations[poses[p]].bones[lName] = { scale: (l === (p - 1)) ? 16 : 0.001 };
      }
    }

    var entityJson = {
      format_version: '1.10.0',
      'minecraft:client_entity': {
        description: {
          identifier: 'minecraft:armor_stand',
          min_engine_version: '1.8.0',
          materials: {
            default: 'armor_stand',
            ghost_blocks: 'entity_alphablend',
          },
          textures: (function () {
            var t = { default: 'textures/entity/armor_stand' };
            t['ghost_blocks_' + modelSlug] = 'textures/entity/ghost_blocks_' + modelSlug;
            return t;
          })(),
          geometry: (function () {
            var g = { default: 'geometry.armor_stand.default' };
            g['ghost_blocks_' + modelSlug] = 'geometry.armor_stand.ghost_blocks_' + modelSlug;
            return g;
          })(),
          animations: {
            default_pose: 'animation.armor_stand.default_pose',
            no_pose: 'animation.armor_stand.no_pose',
            solemn_pose: 'animation.armor_stand.solemn_pose',
            athena_pose: 'animation.armor_stand.athena_pose',
            brandish_pose: 'animation.armor_stand.brandish_pose',
            honor_pose: 'animation.armor_stand.honor_pose',
            entertain_pose: 'animation.armor_stand.entertain_pose',
            salute_pose: 'animation.armor_stand.salute_pose',
            riposte_pose: 'animation.armor_stand.riposte_pose',
            zombie_pose: 'animation.armor_stand.zombie_pose',
            cancan_a_pose: 'animation.armor_stand.cancan_a_pose',
            cancan_b_pose: 'animation.armor_stand.cancan_b_pose',
            hero_pose: 'animation.armor_stand.hero_pose',
            wiggle: 'animation.armor_stand.wiggle',
            'controller.pose': 'controller.animation.armor_stand.pose',
            'controller.wiggling': 'controller.animation.armor_stand.wiggle',
          },
          scripts: {
            initialize: [
              'variable.armor_stand.pose_index = 0;',
              'variable.armor_stand.hurt_time = 0;',
            ],
            animate: ['controller.pose', 'controller.wiggling'],
          },
          render_controllers: [
            'controller.render.armor_stand',
            'controller.render.armor_stand.ghost_blocks',
          ],
          enable_attachables: true,
        },
      },
    };

    var cond = nameTag
      ? "query.get_name == '" + nameTag.replace(/'/g, '') + "'"
      : '1';
    var rcJson = {
      format_version: '1.8.0',
      render_controllers: {
        'controller.render.armor_stand.ghost_blocks': {
          materials: [{ '*': 'Material.ghost_blocks' }],
          geometry: nameTag ? (cond + ' ? Geometry.ghost_blocks_' + modelSlug + ' : Geometry.default') : ('Geometry.ghost_blocks_' + modelSlug),
          textures: [nameTag ? (cond + ' ? Texture.ghost_blocks_' + modelSlug + ' : Texture.default') : ('Texture.ghost_blocks_' + modelSlug)],
        },
      },
    };

    var manifest = {
      format_version: 2,
      header: {
        name: packName,
        description: 'Armor-Stand Hologram pack (' + sx + 'x' + sy + 'x' + sz + ', ' + mats.totalBlocks + ' blocks). Generated by The Antigle.',
        uuid: makeUuid(),
        version: [1, 0, 0],
        min_engine_version: [1, 21, 0],
      },
      modules: [
        {
          type: 'resources',
          uuid: makeUuid(),
          version: [1, 0, 0],
        },
      ],
    };

    var matLines = [
      '=== ' + packName + ' — Material List ===',
      'Size: ' + sx + ' x ' + sy + ' x ' + sz + ' | Total Blocks: ' + mats.totalBlocks,
      nameTag ? ('Armor Stand Name Tag: ' + nameTag) : 'Armor Stand Trigger: All Armor Stands (Pose 0 = All Layers, Poses 1-12 = Layer Cycle)',
      '',
    ];
    mats.list.forEach(function (m) {
      matLines.push(m.name + ': ' + m.count + ' (' + m.stacks + ' stacks + ' + m.remainder + ')');
    });

    var zip = new root.JSZip();
    zip.file('manifest.json', JSON.stringify(manifest, null, 2));
    zip.file('pack_icon.png', await makePackIconPng(packName));
    zip.file('entity/armor_stand.entity.json', JSON.stringify(entityJson, null, 2));
    zip.file('models/entity/armor_stand.ghost_blocks_' + modelSlug + '.geo.json', JSON.stringify(geoJson));
    zip.file('animations/armor_stand.animation.json', JSON.stringify(baseAnim));
    zip.file('render_controllers/armor_stand.ghost_blocks.render_controllers.json', JSON.stringify(rcJson, null, 2));
    zip.file('textures/entity/ghost_blocks_' + modelSlug + '.png', texBlob);
    zip.file('texts/en_US.lang', 'pack.name=' + packName + '\n');
    zip.file('holopack-materials.txt', matLines.join('\n'));

    return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  }

  /* ------------------------------------ Behavior Pack (/structure load) .mcpack */

  async function buildStructureBpMcpack(model, options) {
    if (!root.JSZip) throw new Error('JSZip is required to build .mcpack.');
    var opts = options || {};
    var slug = String(opts.structureName || model.name || 'build')
      .toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32) || 'build';
    var ns = String(opts.namespace || 'antigle').toLowerCase().replace(/[^a-z0-9_]/g, '') || 'antigle';
    var packName = opts.packName || (model.name + ' Structure Pack');

    var mcBytes = writeMcstructure(model, opts);
    var manifest = {
      format_version: 2,
      header: {
        name: packName,
        description: 'Run /structure load ' + ns + ':' + slug + ' ~ ~ ~ in Bedrock (' + model.size.join('x') + ').',
        uuid: makeUuid(),
        version: [1, 0, 0],
        min_engine_version: [1, 26, 0],
      },
      modules: [
        {
          type: 'data',
          uuid: makeUuid(),
          version: [1, 0, 0],
        },
      ],
    };

    var zip = new root.JSZip();
    zip.file('manifest.json', JSON.stringify(manifest, null, 2));
    zip.file('pack_icon.png', await makePackIconPng(packName));
    zip.file('structures/' + ns + '/' + slug + '.mcstructure', mcBytes);
    zip.file('README-usage.txt', 'Activate this Behavior Pack in your Bedrock world (cheats enabled) and run:\n/structure load ' + ns + ':' + slug + ' ~ ~ ~\n');
    return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  }

  return {
    TAG: TAG,
    readNbt: readNbt,
    writeNbt: writeNbt,
    nbtVal: nbtVal,
    nbtPlain: nbtPlain,
    maybeDecompress: maybeDecompress,
    gzipCompress: gzipCompress,
    parseStructureFile: parseStructureFile,
    mapJavaBlock: mapJavaBlock,
    rotateModel: rotateModel,
    computeMaterials: computeMaterials,
    writeMcstructure: writeMcstructure,
    buildHologramMcpack: buildHologramMcpack,
    buildStructureBpMcpack: buildStructureBpMcpack,
  };
});
