/*
 * leveldb-mcpe.js — Pure-JS Minecraft Bedrock LevelDB (leveldb-mcpe)
 * reader, compacting writer, and round-trip verifier.
 *
 * Works in browser main thread, Web Worker (importScripts), and Node.js.
 * Reuses fflate.min.js (zero extra dependencies).
 *
 * Supports:
 *   - CURRENT & MANIFEST-* (32 KiB block log, masked CRC32C, VersionEdit replay)
 *   - .log WriteBatch replay (FULL/FIRST/MIDDLE/LAST fragments, sequence numbers)
 *   - .ldb / .sst SSTables (48-byte footer, restart-compressed data & index blocks)
 *   - Block compression: 0x00 (none), 0x01 (Snappy), 0x02 (zlib), 0x04 (ZLIB_RAW)
 *   - Fresh Level-1 compaction writer & full independent round-trip verification
 */
(function (global) {
  'use strict';

  var LOG_BLOCK_SIZE = 32768;
  var LOG_HEADER_SIZE = 7;
  var FOOTER_SIZE = 48;
  var TABLE_MAGIC = 0xdb4775248b80fb57n;
  var MAX_VARINT_SHIFT = 70n;
  var MAX_DECOMPRESSED_BLOCK = 64 * 1024 * 1024; // 64 MiB safety guard per block
  var MAX_WRITE_BATCH_OPS = 5000000;

  var te = new TextEncoder();
  var td = new TextDecoder('utf-8');

  /* ------------------------------------------------- CRC32C (Castagnoli) */

  var CRC32C_TABLE = new Uint32Array(256);
  for (var ci = 0; ci < 256; ci++) {
    var cc = ci;
    for (var cj = 0; cj < 8; cj++) {
      cc = (cc & 1) ? (0x82f63b78 ^ (cc >>> 1)) : (cc >>> 1);
    }
    CRC32C_TABLE[ci] = cc >>> 0;
  }

  function crc32c(bytes, start, end, seed) {
    var s = start || 0;
    var e = end === undefined ? bytes.length : end;
    var c = ((seed || 0) ^ 0xffffffff) >>> 0;
    for (var i = s; i < e; i++) {
      c = CRC32C_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function maskCrc(crc) {
    return ((((crc >>> 15) | (crc << 17)) >>> 0) + 0xa282ead8) >>> 0;
  }

  /* ------------------------------------------------ Byte & key utilities */

  function readVarint(bytes, pos) {
    var result = 0n;
    var shift = 0n;
    var p = pos;
    while (true) {
      if (p >= bytes.length) throw new Error('Truncated varint at byte ' + p);
      var b = bytes[p++];
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return { value: result, pos: p };
      shift += 7n;
      if (shift > MAX_VARINT_SHIFT) throw new Error('Varint overflow at byte ' + p);
    }
  }

  function writeVarint(out, n) {
    var v = typeof n === 'bigint' ? n : BigInt(n);
    if (v < 0n) throw new Error('Negative varint');
    while (v >= 0x80n) {
      out.push(Number((v & 0x7fn) | 0x80n));
      v >>= 7n;
    }
    out.push(Number(v));
  }

  function concatBytes(parts) {
    var total = 0;
    for (var i = 0; i < parts.length; i++) total += parts[i].length;
    var out = new Uint8Array(total);
    var off = 0;
    for (var j = 0; j < parts.length; j++) {
      out.set(parts[j], off);
      off += parts[j].length;
    }
    return out;
  }

  function compareBytes(a, b) {
    var n = Math.min(a.length, b.length);
    for (var i = 0; i < n; i++) {
      if (a[i] !== b[i]) return a[i] - b[i];
    }
    return a.length - b.length;
  }

  function equalBytes(a, b) {
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function toHex(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i++) {
      var h = bytes[i].toString(16);
      out += h.length === 1 ? '0' + h : h;
    }
    return out;
  }

  // Bijective byte-string key (half the memory of hex in large Map<string, ...>).
  function toBinaryKey(bytes) {
    if (bytes.length <= 1024) {
      var s = '';
      for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
      return s;
    }
    var parts = [];
    for (var off = 0; off < bytes.length; off += 1024) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(off, Math.min(off + 1024, bytes.length))));
    }
    return parts.join('');
  }

  function makeInternalKey(userKey, seq, type) {
    var out = new Uint8Array(userKey.length + 8);
    out.set(userKey, 0);
    var tag = (BigInt(seq) << 8n) | BigInt(type & 0xff);
    new DataView(out.buffer).setBigUint64(userKey.length, tag, true);
    return out;
  }

  function splitInternalKey(ikey) {
    if (ikey.length < 8) throw new Error('InternalKey shorter than 8 bytes');
    var dv = new DataView(ikey.buffer, ikey.byteOffset, ikey.byteLength);
    var tag = dv.getBigUint64(ikey.length - 8, true);
    return {
      userKey: ikey.subarray(0, ikey.length - 8),
      seq: tag >> 8n,
      type: Number(tag & 0xffn)
    };
  }

  /* -------------------------------------------- Pure-JS raw Snappy decoder */

  function decompressSnappy(src) {
    var vr = readVarint(src, 0);
    var targetLen = Number(vr.value);
    if (!isFinite(targetLen) || targetLen < 0 || targetLen > MAX_DECOMPRESSED_BLOCK) {
      throw new Error('Snappy uncompressed length invalid: ' + vr.value.toString());
    }
    var dst = new Uint8Array(targetLen);
    var sPos = vr.pos;
    var dPos = 0;

    while (sPos < src.length) {
      var tag = src[sPos++];
      var kind = tag & 0x03;
      var len, offset, i;
      if (kind === 0) {
        // Literal
        len = (tag >>> 2);
        if (len < 60) {
          len += 1;
        } else {
          var extraBytes = len - 59;
          if (sPos + extraBytes > src.length) throw new Error('Truncated Snappy literal length');
          len = 0;
          for (i = 0; i < extraBytes; i++) len |= src[sPos++] << (8 * i);
          len += 1;
        }
        if (sPos + len > src.length || dPos + len > targetLen) {
          throw new Error('Snappy literal out of bounds');
        }
        dst.set(src.subarray(sPos, sPos + len), dPos);
        sPos += len;
        dPos += len;
      } else if (kind === 1) {
        // Copy with 1-byte offset
        if (sPos >= src.length) throw new Error('Truncated Snappy copy-1');
        len = ((tag >>> 2) & 0x07) + 4;
        offset = ((tag & 0xe0) << 3) | src[sPos++];
        if (offset === 0 || offset > dPos || dPos + len > targetLen) {
          throw new Error('Snappy copy-1 out of bounds');
        }
        for (i = 0; i < len; i++) dst[dPos + i] = dst[dPos - offset + i];
        dPos += len;
      } else if (kind === 2) {
        // Copy with 2-byte offset
        if (sPos + 2 > src.length) throw new Error('Truncated Snappy copy-2');
        len = (tag >>> 2) + 1;
        offset = src[sPos] | (src[sPos + 1] << 8);
        sPos += 2;
        if (offset === 0 || offset > dPos || dPos + len > targetLen) {
          throw new Error('Snappy copy-2 out of bounds');
        }
        for (i = 0; i < len; i++) dst[dPos + i] = dst[dPos - offset + i];
        dPos += len;
      } else {
        // Copy with 4-byte offset
        if (sPos + 4 > src.length) throw new Error('Truncated Snappy copy-4');
        len = (tag >>> 2) + 1;
        offset = (src[sPos] | (src[sPos + 1] << 8) | (src[sPos + 2] << 16) | (src[sPos + 3] << 24)) >>> 0;
        sPos += 4;
        if (offset === 0 || offset > dPos || dPos + len > targetLen) {
          throw new Error('Snappy copy-4 out of bounds');
        }
        for (i = 0; i < len; i++) dst[dPos + i] = dst[dPos - offset + i];
        dPos += len;
      }
    }
    if (dPos !== targetLen) {
      throw new Error('Snappy output length mismatch (' + dPos + ' != ' + targetLen + ')');
    }
    return dst;
  }

  /* -------------------------------------------- LevelDB block log IO */

  function readLogRecords(bytes, label) {
    var records = [];
    var errors = [];
    var pos = 0;
    var frag = [];
    var inFrag = false;
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    while (pos < bytes.length) {
      var blockStart = Math.floor(pos / LOG_BLOCK_SIZE) * LOG_BLOCK_SIZE;
      var leftover = (blockStart + LOG_BLOCK_SIZE) - pos;
      if (leftover < LOG_HEADER_SIZE) {
        pos = blockStart + LOG_BLOCK_SIZE;
        continue;
      }
      if (pos + LOG_HEADER_SIZE > bytes.length) {
        errors.push({ file: label, offset: pos, message: 'Truncated log header' });
        break;
      }
      var storedMasked = dv.getUint32(pos, true);
      var len = dv.getUint16(pos + 4, true);
      var type = bytes[pos + 6];
      if (type === 0 && len === 0 && storedMasked === 0) {
        pos = blockStart + LOG_BLOCK_SIZE;
        continue;
      }
      if (pos + LOG_HEADER_SIZE + len > bytes.length || pos + LOG_HEADER_SIZE + len > blockStart + LOG_BLOCK_SIZE) {
        errors.push({ file: label, offset: pos, message: 'Corrupt log record length (' + len + ')' });
        break;
      }
      var actualCrc = maskCrc(crc32c(bytes, pos + 6, pos + LOG_HEADER_SIZE + len));
      if (actualCrc !== storedMasked) {
        errors.push({
          file: label,
          offset: pos,
          message: 'Log CRC32C mismatch (got 0x' + actualCrc.toString(16) + ', expected 0x' + storedMasked.toString(16) + ')'
        });
        inFrag = false;
        frag = [];
        pos += LOG_HEADER_SIZE + len;
        continue;
      }
      var payload = bytes.subarray(pos + LOG_HEADER_SIZE, pos + LOG_HEADER_SIZE + len);
      pos += LOG_HEADER_SIZE + len;

      if (type === 1) {
        records.push(payload.slice());
        inFrag = false;
        frag = [];
      } else if (type === 2) {
        frag = [payload.slice()];
        inFrag = true;
      } else if (type === 3 && inFrag) {
        frag.push(payload.slice());
      } else if (type === 4 && inFrag) {
        frag.push(payload.slice());
        records.push(concatBytes(frag));
        inFrag = false;
        frag = [];
      } else {
        errors.push({ file: label, offset: pos, message: 'Unexpected log fragment type ' + type });
        inFrag = false;
        frag = [];
      }
    }
    if (inFrag) {
      errors.push({ file: label, offset: bytes.length, message: 'Unterminated fragmented log record at EOF' });
    }
    return { records: records, errors: errors };
  }

  function writeLogRecords(records) {
    var chunks = [];
    var blockOffset = 0;
    for (var r = 0; r < records.length; r++) {
      var rec = records[r];
      var off = 0;
      var first = true;
      do {
        var leftover = LOG_BLOCK_SIZE - blockOffset;
        if (leftover < LOG_HEADER_SIZE) {
          if (leftover > 0) chunks.push(new Uint8Array(leftover));
          blockOffset = 0;
        }
        var avail = LOG_BLOCK_SIZE - blockOffset - LOG_HEADER_SIZE;
        var take = Math.min(avail, rec.length - off);
        var last = (off + take === rec.length);
        var type = (first && last) ? 1 : first ? 2 : last ? 4 : 3;
        var hdr = new Uint8Array(LOG_HEADER_SIZE);
        hdr[6] = type;
        var body = rec.subarray(off, off + take);
        var fullCrc = crc32c(body, 0, body.length, crc32c(hdr, 6, 7));
        var dv = new DataView(hdr.buffer);
        dv.setUint32(0, maskCrc(fullCrc), true);
        dv.setUint16(4, take, true);
        chunks.push(hdr, body);
        blockOffset += LOG_HEADER_SIZE + take;
        off += take;
        first = false;
      } while (off < rec.length);
    }
    return concatBytes(chunks);
  }

  /* ---------------------------------------------- MANIFEST VersionEdit IO */

  function parseManifest(bytes, label) {
    var log = readLogRecords(bytes, label);
    var state = {
      comparator: null,
      logNumber: 0n,
      prevLogNumber: 0n,
      nextFileNumber: 0n,
      lastSequence: 0n,
      files: new Map(),
      recordCount: log.records.length,
      errors: log.errors.slice()
    };

    for (var r = 0; r < log.records.length; r++) {
      var rec = log.records[r];
      var p = 0;
      try {
        while (p < rec.length) {
          var tag = readVarint(rec, p); p = tag.pos;
          var t = Number(tag.value);
          if (t === 1) {
            var cl = readVarint(rec, p); p = cl.pos;
            var cLen = Number(cl.value);
            if (p + cLen > rec.length) throw new Error('Truncated comparator name');
            state.comparator = td.decode(rec.subarray(p, p + cLen));
            p += cLen;
          } else if (t === 2) {
            var ln = readVarint(rec, p); p = ln.pos;
            state.logNumber = ln.value;
          } else if (t === 3) {
            var nf = readVarint(rec, p); p = nf.pos;
            state.nextFileNumber = nf.value;
          } else if (t === 4) {
            var ls = readVarint(rec, p); p = ls.pos;
            state.lastSequence = ls.value;
          } else if (t === 5) {
            var lvl5 = readVarint(rec, p); p = lvl5.pos;
            var kl5 = readVarint(rec, p); p = kl5.pos;
            if (p + Number(kl5.value) > rec.length) throw new Error('Truncated compact pointer');
            p += Number(kl5.value);
          } else if (t === 6) {
            var lvl6 = readVarint(rec, p); p = lvl6.pos;
            var num6 = readVarint(rec, p); p = num6.pos;
            state.files.delete(Number(num6.value));
          } else if (t === 7) {
            var lvl7 = readVarint(rec, p); p = lvl7.pos;
            var num7 = readVarint(rec, p); p = num7.pos;
            var sz7 = readVarint(rec, p); p = sz7.pos;
            var sl = readVarint(rec, p); p = sl.pos;
            var sLen = Number(sl.value);
            if (p + sLen > rec.length) throw new Error('Truncated smallest key in VersionEdit');
            var smallest = rec.slice(p, p + sLen); p += sLen;
            var ll = readVarint(rec, p); p = ll.pos;
            var lLen = Number(ll.value);
            if (p + lLen > rec.length) throw new Error('Truncated largest key in VersionEdit');
            var largest = rec.slice(p, p + lLen); p += lLen;
            state.files.set(Number(num7.value), {
              level: Number(lvl7.value),
              fileNumber: Number(num7.value),
              size: Number(sz7.value),
              smallest: smallest,
              largest: largest
            });
          } else if (t === 9) {
            var pln = readVarint(rec, p); p = pln.pos;
            state.prevLogNumber = pln.value;
          } else {
            state.errors.push({ file: label, offset: p, message: 'Unknown VersionEdit tag ' + t + ' in record ' + r });
            break;
          }
        }
      } catch (err) {
        state.errors.push({ file: label, offset: p, message: 'VersionEdit parse error in record ' + r + ': ' + err.message });
      }
    }
    return state;
  }

  function encodeVersionEdit(opts) {
    var out = [];
    function pushBytes(b) {
      writeVarint(out, b.length);
      for (var i = 0; i < b.length; i++) out.push(b[i]);
    }
    if (opts.comparator) {
      writeVarint(out, 1);
      pushBytes(te.encode(opts.comparator));
    }
    writeVarint(out, 2); writeVarint(out, opts.logNumber);
    writeVarint(out, 3); writeVarint(out, opts.nextFileNumber);
    writeVarint(out, 4); writeVarint(out, opts.lastSequence);
    var files = opts.newFiles || [];
    for (var f = 0; f < files.length; f++) {
      var info = files[f];
      writeVarint(out, 7);
      writeVarint(out, info.level);
      writeVarint(out, info.fileNumber);
      writeVarint(out, info.size);
      pushBytes(info.smallest);
      pushBytes(info.largest);
    }
    return new Uint8Array(out);
  }

  /* ---------------------------------------------- SSTable (.ldb/.sst) IO */

  function readBlockHandle(bytes, pos) {
    var off = readVarint(bytes, pos);
    var sz = readVarint(bytes, off.pos);
    return { offset: Number(off.value), size: Number(sz.value), pos: sz.pos };
  }

  function writeBlockHandle(out, offset, size) {
    writeVarint(out, offset);
    writeVarint(out, size);
  }

  function readPhysicalBlock(table, handle, label, fflate) {
    var offset = handle.offset;
    var size = handle.size;
    if (!isFinite(offset) || !isFinite(size) || offset < 0 || size < 0 || offset + size + 5 > table.length) {
      throw new Error(label + ': block handle out of bounds (' + offset + '+' + size + ')');
    }
    var compType = table[offset + size];
    var dv = new DataView(table.buffer, table.byteOffset, table.byteLength);
    var storedCrc = dv.getUint32(offset + size + 1, true);
    var actualCrc = maskCrc(crc32c(table, offset, offset + size + 1));
    if (actualCrc !== storedCrc) {
      throw new Error(label + ': CRC32C mismatch at offset ' + offset);
    }
    var payload = table.subarray(offset, offset + size);
    var data;
    if (compType === 0) {
      data = payload;
    } else if (compType === 1) {
      data = decompressSnappy(payload);
    } else if (compType === 2) {
      data = fflate.unzlibSync(payload);
    } else if (compType === 4) {
      data = fflate.inflateSync(payload);
    } else {
      throw new Error(label + ': unsupported block compression type ' + compType);
    }
    if (data.length > MAX_DECOMPRESSED_BLOCK) {
      throw new Error(label + ': decompressed block exceeds safety limit');
    }
    return { data: data, compType: compType };
  }

  function decodeBlockEntries(block) {
    if (block.length < 4) throw new Error('Block smaller than 4 bytes');
    var dv = new DataView(block.buffer, block.byteOffset, block.byteLength);
    var numRestarts = dv.getUint32(block.length - 4, true);
    var limit = block.length - 4 - numRestarts * 4;
    if (limit < 0 || numRestarts > block.length) throw new Error('Corrupt block restart table');
    var entries = [];
    var p = 0;
    var lastKey = new Uint8Array(0);
    while (p < limit) {
      var sh = readVarint(block, p); p = sh.pos;
      var ns = readVarint(block, p); p = ns.pos;
      var vl = readVarint(block, p); p = vl.pos;
      var shared = Number(sh.value);
      var nonShared = Number(ns.value);
      var valLen = Number(vl.value);
      if (shared > lastKey.length || nonShared < 0 || valLen < 0 || p + nonShared + valLen > limit) {
        throw new Error('Corrupt block entry at offset ' + p);
      }
      var key = new Uint8Array(shared + nonShared);
      if (shared > 0) key.set(lastKey.subarray(0, shared), 0);
      key.set(block.subarray(p, p + nonShared), shared);
      p += nonShared;
      var value = block.slice(p, p + valLen);
      p += valLen;
      entries.push({ key: key, value: value });
      lastKey = key;
    }
    return entries;
  }

  function readTable(bytes, label, fflate) {
    if (bytes.length < FOOTER_SIZE) {
      return { records: [], blockErrors: [{ file: label, offset: 0, message: 'File too small for SSTable footer' }], compCounts: {}, fatal: true };
    }
    var fStart = bytes.length - FOOTER_SIZE;
    var fdv = new DataView(bytes.buffer, bytes.byteOffset + fStart, FOOTER_SIZE);
    var magic = fdv.getBigUint64(40, true);
    if (magic !== TABLE_MAGIC) {
      return { records: [], blockErrors: [{ file: label, offset: fStart, message: 'Bad SSTable magic (0x' + magic.toString(16) + ')' }], compCounts: {}, fatal: true };
    }
    var idxEntries;
    var compCounts = {};
    try {
      var metaH = readBlockHandle(bytes, fStart);
      var idxH = readBlockHandle(bytes, metaH.pos);
      var idxPhys = readPhysicalBlock(bytes, idxH, label + ':index', fflate);
      idxEntries = decodeBlockEntries(idxPhys.data);
    } catch (err) {
      return { records: [], blockErrors: [{ file: label, offset: fStart, message: 'Corrupt index block: ' + err.message }], compCounts: compCounts, fatal: true };
    }

    var records = [];
    var blockErrors = [];
    for (var i = 0; i < idxEntries.length; i++) {
      var bh;
      try {
        bh = readBlockHandle(idxEntries[i].value, 0);
      } catch (err) {
        blockErrors.push({ file: label, offset: i, message: 'Corrupt index entry handle: ' + err.message });
        continue;
      }
      try {
        var phys = readPhysicalBlock(bytes, bh, label + ':data@' + bh.offset, fflate);
        compCounts[phys.compType] = (compCounts[phys.compType] || 0) + 1;
        var ents = decodeBlockEntries(phys.data);
        for (var j = 0; j < ents.length; j++) {
          var sk = splitInternalKey(ents[j].key);
          records.push({ userKey: sk.userKey, seq: sk.seq, type: sk.type, value: ents[j].value });
        }
      } catch (err2) {
        blockErrors.push({ file: label, offset: bh.offset, message: err2.message });
      }
    }
    return { records: records, blockErrors: blockErrors, compCounts: compCounts, fatal: false };
  }

  function encodeDataBlock(entries, restartInterval) {
    var interval = restartInterval || 16;
    var parts = [];
    var restarts = [];
    var offset = 0;
    var lastKey = new Uint8Array(0);
    for (var i = 0; i < entries.length; i++) {
      var key = entries[i].key;
      var value = entries[i].value;
      var shared = 0;
      if (i % interval === 0) {
        restarts.push(offset);
      } else {
        var maxS = Math.min(lastKey.length, key.length);
        while (shared < maxS && lastKey[shared] === key[shared]) shared++;
      }
      var hdr = [];
      writeVarint(hdr, shared);
      writeVarint(hdr, key.length - shared);
      writeVarint(hdr, value.length);
      var hBuf = new Uint8Array(hdr);
      var kDelta = key.subarray(shared);
      parts.push(hBuf, kDelta, value);
      offset += hBuf.length + kDelta.length + value.length;
      lastKey = key;
    }
    var trailer = new Uint8Array((restarts.length + 1) * 4);
    var dv = new DataView(trailer.buffer);
    for (var r = 0; r < restarts.length; r++) dv.setUint32(r * 4, restarts[r], true);
    dv.setUint32(restarts.length * 4, restarts.length, true);
    parts.push(trailer);
    return concatBytes(parts);
  }

  function finishPhysicalBlock(raw, compType, fflate) {
    var payload = raw;
    var usedType = 0;
    if (compType === 4) {
      var compRaw = fflate.deflateSync(raw, { level: 6 });
      if (compRaw.length < raw.length - (raw.length >> 3)) {
        payload = compRaw;
        usedType = 4;
      }
    } else if (compType === 2) {
      var compZ = fflate.zlibSync(raw, { level: 6 });
      if (compZ.length < raw.length - (raw.length >> 3)) {
        payload = compZ;
        usedType = 2;
      }
    }
    var trailer = new Uint8Array(5);
    trailer[0] = usedType;
    var crc = crc32c(trailer, 0, 1, crc32c(payload));
    new DataView(trailer.buffer).setUint32(1, maskCrc(crc), true);
    return { bytes: concatBytes([payload, trailer]), size: payload.length };
  }

  function buildSSTable(internalEntries, opts, fflate) {
    var blockSize = (opts && opts.blockSize) || 4096;
    var compType = (opts && opts.compType !== undefined) ? opts.compType : 4;
    var parts = [];
    var indexEntries = [];
    var offset = 0;
    var cur = [];
    var curBytes = 0;

    function flush() {
      if (!cur.length) return;
      var raw = encodeDataBlock(cur, 16);
      var fin = finishPhysicalBlock(raw, compType, fflate);
      var handle = [];
      writeBlockHandle(handle, offset, fin.size);
      indexEntries.push({ key: cur[cur.length - 1].key, value: new Uint8Array(handle) });
      parts.push(fin.bytes);
      offset += fin.bytes.length;
      cur = [];
      curBytes = 0;
    }

    for (var i = 0; i < internalEntries.length; i++) {
      var e = internalEntries[i];
      cur.push(e);
      curBytes += e.key.length + e.value.length + 12;
      if (curBytes >= blockSize) flush();
    }
    flush();

    var metaOff = offset;
    var metaFin = finishPhysicalBlock(encodeDataBlock([], 1), 0, fflate);
    parts.push(metaFin.bytes);
    offset += metaFin.bytes.length;

    var idxOff = offset;
    var idxFin = finishPhysicalBlock(encodeDataBlock(indexEntries, 1), compType, fflate);
    parts.push(idxFin.bytes);
    offset += idxFin.bytes.length;

    var footer = new Uint8Array(FOOTER_SIZE);
    var hBytes = [];
    writeBlockHandle(hBytes, metaOff, metaFin.size);
    writeBlockHandle(hBytes, idxOff, idxFin.size);
    footer.set(hBytes, 0);
    new DataView(footer.buffer).setBigUint64(40, TABLE_MAGIC, true);
    parts.push(footer);

    return {
      bytes: concatBytes(parts),
      smallest: internalEntries[0].key,
      largest: internalEntries[internalEntries.length - 1].key
    };
  }

  /* -------------------------------------------------- WriteBatch (.log) IO */

  function parseWriteBatch(bytes) {
    if (bytes.length < 12) throw new Error('WriteBatch shorter than 12 bytes');
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var seq = dv.getBigUint64(0, true);
    var count = dv.getUint32(8, true);
    if (count > MAX_WRITE_BATCH_OPS) throw new Error('WriteBatch op count exceeds safety limit: ' + count);
    var ops = [];
    var p = 12;
    for (var i = 0; i < count; i++) {
      if (p >= bytes.length) throw new Error('Truncated WriteBatch at op ' + i);
      var type = bytes[p++];
      var kl = readVarint(bytes, p); p = kl.pos;
      var kLen = Number(kl.value);
      if (p + kLen > bytes.length) throw new Error('Truncated WriteBatch key at op ' + i);
      var key = bytes.slice(p, p + kLen); p += kLen;
      if (type === 1) {
        var vl = readVarint(bytes, p); p = vl.pos;
        var vLen = Number(vl.value);
        if (p + vLen > bytes.length) throw new Error('Truncated WriteBatch value at op ' + i);
        var val = bytes.slice(p, p + vLen); p += vLen;
        ops.push({ userKey: key, seq: seq++, type: 1, value: val });
      } else if (type === 0) {
        ops.push({ userKey: key, seq: seq++, type: 0, value: new Uint8Array(0) });
      } else {
        throw new Error('Unknown WriteBatch entry type ' + type + ' at op ' + i);
      }
    }
    return ops;
  }

  function encodeWriteBatch(startSeq, ops) {
    var head = new Uint8Array(12);
    var dv = new DataView(head.buffer);
    dv.setBigUint64(0, BigInt(startSeq), true);
    dv.setUint32(8, ops.length, true);
    var body = [];
    for (var i = 0; i < ops.length; i++) {
      var op = ops[i];
      body.push(op.type);
      writeVarint(body, op.userKey.length);
      for (var k = 0; k < op.userKey.length; k++) body.push(op.userKey[k]);
      if (op.type === 1) {
        writeVarint(body, op.value.length);
        for (var v = 0; v < op.value.length; v++) body.push(op.value[v]);
      }
    }
    return concatBytes([head, new Uint8Array(body)]);
  }

  /* --------------------------------------------------- Open / compact DB */

  function pad6(num) {
    var s = String(num);
    while (s.length < 6) s = '0' + s;
    return s;
  }

  function openDatabase(dbFiles, options) {
    var opts = options || {};
    var fflate = opts.fflate || global.fflate;
    if (!fflate) throw new Error('fflate library is required.');
    var onProgress = opts.onProgress || function () {};
    var shouldCancel = opts.shouldCancel || function () { return false; };

    var dbIssues = []; // structural DB issues (manifest, CURRENT, missing/corrupt tables, log errors)
    var fatalStructure = false;

    var currentBytes = dbFiles.get('CURRENT');
    if (!currentBytes) {
      throw new Error('Missing db/CURRENT file — this does not look like a valid Bedrock LevelDB database.');
    }
    var manifestName = td.decode(currentBytes).trim();
    if (!manifestName || !/^MANIFEST-\d+$/.test(manifestName)) {
      throw new Error('db/CURRENT points to an invalid manifest name.');
    }
    var manifestBytes = dbFiles.get(manifestName);
    if (!manifestBytes) {
      throw new Error('Missing db/' + manifestName + ' referenced by db/CURRENT.');
    }

    var manifest = parseManifest(manifestBytes, manifestName);
    if (manifest.comparator && manifest.comparator !== 'leveldb.BytewiseComparator') {
      dbIssues.push({ severity: 'fatal', file: manifestName, message: 'Unexpected LevelDB comparator: ' + manifest.comparator });
      fatalStructure = true;
    }
    manifest.errors.forEach(function (e) {
      dbIssues.push({ severity: 'error', file: e.file, offset: e.offset, message: e.message });
      fatalStructure = true;
    });

    var manifestFiles = Array.from(manifest.files.values()).sort(function (a, b) {
      return a.fileNumber - b.fileNumber;
    });
    var logFiles = [];
    var referencedTableNames = new Set();
    var orphanFiles = [];

    dbFiles.forEach(function (_, name) {
      var m = /^(\d+)\.log$/.exec(name);
      if (m) {
        var num = BigInt(m[1]);
        if (num >= manifest.logNumber || (manifest.prevLogNumber > 0n && num === manifest.prevLogNumber)) {
          logFiles.push({ name: name, num: num });
        } else {
          orphanFiles.push(name);
        }
      }
    });
    logFiles.sort(function (a, b) { return a.num < b.num ? -1 : a.num > b.num ? 1 : 0; });

    var totalSources = manifestFiles.length + logFiles.length;
    var doneSources = 0;
    var latest = new Map();
    var compTotals = {};
    var totalEntriesRead = 0;

    function mergeRecord(rec) {
      totalEntriesRead += 1;
      var bk = toBinaryKey(rec.userKey);
      var prev = latest.get(bk);
      if (!prev || rec.seq > prev.seq || (rec.seq === prev.seq && rec.type > prev.type)) {
        latest.set(bk, rec);
      }
    }

    for (var i = 0; i < manifestFiles.length; i++) {
      if (shouldCancel()) throw new Error('__CANCELLED__');
      var f = manifestFiles[i];
      var pad = pad6(f.fileNumber);
      var tblName = dbFiles.has(pad + '.ldb') ? (pad + '.ldb') : (dbFiles.has(pad + '.sst') ? (pad + '.sst') : null);
      if (!tblName) {
        dbIssues.push({ severity: 'error', file: pad + '.ldb', message: 'Missing SSTable referenced by ' + manifestName });
        fatalStructure = true;
        doneSources += 1;
        continue;
      }
      referencedTableNames.add(tblName);
      var tbl = readTable(dbFiles.get(tblName), tblName, fflate);
      if (tbl.fatal) fatalStructure = true;
      tbl.blockErrors.forEach(function (be) {
        dbIssues.push({ severity: tbl.fatal ? 'fatal' : 'error', file: be.file, offset: be.offset, message: be.message });
      });
      Object.keys(tbl.compCounts).forEach(function (ct) {
        compTotals[ct] = (compTotals[ct] || 0) + tbl.compCounts[ct];
      });
      for (var r = 0; r < tbl.records.length; r++) mergeRecord(tbl.records[r]);
      doneSources += 1;
      onProgress({ done: doneSources, total: Math.max(1, totalSources), file: tblName });
    }

    // Track .ldb/.sst files on disk that MANIFEST no longer references (stale/orphan tables).
    dbFiles.forEach(function (_, name) {
      if (/\.(ldb|sst)$/i.test(name) && !referencedTableNames.has(name)) {
        orphanFiles.push(name);
      }
    });

    for (var li = 0; li < logFiles.length; li++) {
      if (shouldCancel()) throw new Error('__CANCELLED__');
      var lf = logFiles[li];
      var logRes = readLogRecords(dbFiles.get(lf.name), lf.name);
      logRes.errors.forEach(function (e) {
        dbIssues.push({ severity: 'error', file: e.file, offset: e.offset, message: e.message });
      });
      for (var lr = 0; lr < logRes.records.length; lr++) {
        try {
          var ops = parseWriteBatch(logRes.records[lr]);
          for (var oi = 0; oi < ops.length; oi++) mergeRecord(ops[oi]);
        } catch (err) {
          dbIssues.push({ severity: 'error', file: lf.name, offset: lr, message: 'Corrupt WriteBatch: ' + err.message });
        }
      }
      doneSources += 1;
      onProgress({ done: doneSources, total: Math.max(1, totalSources), file: lf.name });
    }

    var live = new Map();
    var tombstonesDropped = 0;
    latest.forEach(function (rec, bk) {
      if (rec.type === 1) live.set(bk, { key: rec.userKey, value: rec.value, seq: rec.seq });
      else tombstonesDropped += 1;
    });

    // Pick output compression matching predominant input (default ZLIB_RAW = 4 for Bedrock).
    var preferredComp = 4;
    if ((compTotals[2] || 0) > (compTotals[4] || 0) && (compTotals[2] || 0) > 0) {
      preferredComp = 2;
    }

    return {
      live: live,
      manifestName: manifestName,
      manifest: manifest,
      dbIssues: dbIssues,
      fatalStructure: fatalStructure,
      orphanFiles: orphanFiles.sort(),
      stats: {
        tablesRead: referencedTableNames.size,
        logsRead: logFiles.length,
        entriesRead: totalEntriesRead,
        liveKeys: live.size,
        tombstonesDropped: tombstonesDropped,
        compressionCounts: compTotals,
        preferredCompression: preferredComp
      }
    };
  }

  function writeCompactedDatabase(entries, options) {
    var opts = options || {};
    var fflate = opts.fflate || global.fflate;
    if (!fflate) throw new Error('fflate library is required.');
    var compType = opts.compType !== undefined ? opts.compType : 4;
    var targetTableBytes = opts.targetTableBytes || (4 * 1024 * 1024);
    var onProgress = opts.onProgress || function () {};
    var shouldCancel = opts.shouldCancel || function () { return false; };

    var sorted = entries.slice().sort(function (a, b) {
      return compareBytes(a.key, b.key);
    });

    var dbOut = new Map();
    var newFiles = [];
    var nextFileNum = 3; // MANIFEST-000001, 000002.log, 000003.ldb+
    var idx = 0;

    while (idx < sorted.length) {
      if (shouldCancel()) throw new Error('__CANCELLED__');
      var batch = [];
      var batchRaw = 0;
      while (idx < sorted.length) {
        var item = sorted[idx];
        var est = item.key.length + item.value.length + 16;
        if (batch.length > 0 && batchRaw + est > targetTableBytes) break;
        batch.push({ key: makeInternalKey(item.key, BigInt(idx + 1), 1), value: item.value });
        batchRaw += est;
        idx += 1;
      }
      var sst = buildSSTable(batch, { blockSize: 4096, compType: compType }, fflate);
      var fNum = nextFileNum++;
      dbOut.set(pad6(fNum) + '.ldb', sst.bytes);
      newFiles.push({
        level: 1,
        fileNumber: fNum,
        size: sst.bytes.length,
        smallest: sst.smallest,
        largest: sst.largest
      });
      onProgress({ done: idx, total: Math.max(1, sorted.length), tableNumber: fNum });
    }

    var manifestBytes = writeLogRecords([
      encodeVersionEdit({
        comparator: 'leveldb.BytewiseComparator',
        logNumber: 2n,
        nextFileNumber: BigInt(nextFileNum),
        lastSequence: BigInt(sorted.length),
        newFiles: newFiles
      })
    ]);

    dbOut.set('CURRENT', te.encode('MANIFEST-000001\n'));
    dbOut.set('MANIFEST-000001', manifestBytes);
    dbOut.set('000002.log', new Uint8Array(0));

    return { dbFiles: dbOut, tableCount: newFiles.length, lastSequence: sorted.length };
  }

  function verifyRoundTrip(expectedEntries, dbFiles, deletedKeyList, fflate) {
    var reopened = openDatabase(dbFiles, { fflate: fflate });
    var errors = [];
    if (reopened.fatalStructure) errors.push('Reopened database reported fatal structure damage.');
    if (reopened.dbIssues.length) {
      reopened.dbIssues.forEach(function (iss) {
        errors.push(iss.file + ': ' + iss.message);
      });
    }
    if (reopened.live.size !== expectedEntries.length) {
      errors.push('Key count mismatch after reopen: expected ' + expectedEntries.length + ', got ' + reopened.live.size);
    }
    for (var i = 0; i < expectedEntries.length; i++) {
      var exp = expectedEntries[i];
      var got = reopened.live.get(toBinaryKey(exp.key));
      if (!got) {
        errors.push('Missing surviving key after reopen (hex prefix ' + toHex(exp.key.subarray(0, 12)) + ')');
        if (errors.length >= 20) break;
      } else if (!equalBytes(got.value, exp.value)) {
        errors.push('Value mismatch after reopen (hex prefix ' + toHex(exp.key.subarray(0, 12)) + ')');
        if (errors.length >= 20) break;
      }
    }
    var deleted = deletedKeyList || [];
    for (var d = 0; d < deleted.length; d++) {
      if (reopened.live.has(toBinaryKey(deleted[d]))) {
        errors.push('Deleted key still present after reopen (hex prefix ' + toHex(deleted[d].subarray(0, 12)) + ')');
        if (errors.length >= 20) break;
      }
    }
    return { ok: errors.length === 0, errors: errors, reopenedStats: reopened.stats };
  }

  var api = {
    TABLE_MAGIC: TABLE_MAGIC,
    FOOTER_SIZE: FOOTER_SIZE,
    LOG_BLOCK_SIZE: LOG_BLOCK_SIZE,
    crc32c: crc32c,
    maskCrc: maskCrc,
    decompressSnappy: decompressSnappy,
    readVarint: readVarint,
    writeVarint: writeVarint,
    concatBytes: concatBytes,
    compareBytes: compareBytes,
    equalBytes: equalBytes,
    toHex: toHex,
    toBinaryKey: toBinaryKey,
    makeInternalKey: makeInternalKey,
    splitInternalKey: splitInternalKey,
    readLogRecords: readLogRecords,
    writeLogRecords: writeLogRecords,
    parseManifest: parseManifest,
    encodeVersionEdit: encodeVersionEdit,
    readTable: readTable,
    buildSSTable: buildSSTable,
    parseWriteBatch: parseWriteBatch,
    encodeWriteBatch: encodeWriteBatch,
    openDatabase: openDatabase,
    writeCompactedDatabase: writeCompactedDatabase,
    verifyRoundTrip: verifyRoundTrip
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.LevelDBMcpe = api;
})(typeof window !== 'undefined' ? window : globalThis);
