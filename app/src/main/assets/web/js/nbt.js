/* Minimal little-endian NBT (Bedrock .mcstructure) reader/writer. No deps. */
(function (global) {
  'use strict';

  var TAG = { END: 0, BYTE: 1, SHORT: 2, INT: 3, LONG: 4, FLOAT: 5, DOUBLE: 6,
              BYTE_ARRAY: 7, STRING: 8, LIST: 9, COMPOUND: 10, INT_ARRAY: 11, LONG_ARRAY: 12 };

  function NbtWriter() {
    this.chunks = [];
    this.length = 0;
  }
  NbtWriter.prototype.u8 = function (v) { this.chunks.push(Uint8Array.of(v & 0xff)); this.length += 1; };
  NbtWriter.prototype.i8 = function (v) { this.u8(v < 0 ? v + 256 : v); };
  NbtWriter.prototype.u16 = function (v) { var b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v & 0xffff, true); this.chunks.push(b); this.length += 2; };
  NbtWriter.prototype.i16 = function (v) { var b = new Uint8Array(2); new DataView(b.buffer).setInt16(0, v | 0, true); this.chunks.push(b); this.length += 2; };
  NbtWriter.prototype.i32 = function (v) { var b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, v | 0, true); this.chunks.push(b); this.length += 4; };
  NbtWriter.prototype.i64 = function (v) {
    var b = new Uint8Array(8), dv = new DataView(b.buffer);
    var big = (typeof BigInt === 'function') ? BigInt(v) : null;
    if (big === null) { dv.setUint32(0, v >>> 0, true); dv.setUint32(4, 0, true); }
    else { dv.setBigInt64(0, big, true); }
    this.chunks.push(b); this.length += 8;
  };
  NbtWriter.prototype.f32 = function (v) { var b = new Uint8Array(4); new DataView(b.buffer).setFloat32(0, v, true); this.chunks.push(b); this.length += 4; };
  NbtWriter.prototype.f64 = function (v) { var b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v, true); this.chunks.push(b); this.length += 8; };
  NbtWriter.prototype.bytes = function (arr) { this.chunks.push(arr instanceof Uint8Array ? arr : Uint8Array.from(arr)); this.length += (arr.length || arr.byteLength); };
  NbtWriter.prototype.str = function (s) {
    var utf8 = unescape(encodeURIComponent(s));
    this.u16(utf8.length);
    for (var i = 0; i < utf8.length; i++) this.u8(utf8.charCodeAt(i));
  };

  // value -> {t: TAG, v: value}
  // {t, v} tag helpers for values inside compound objects
  function compound(obj) { return { t: TAG.COMPOUND, v: obj }; }
  function int(v) { return { t: TAG.INT, v: v | 0 }; }
  function byte(v) { return { t: TAG.BYTE, v: v & 0xff }; }
  function str(v) { return { t: TAG.STRING, v: String(v) }; }
  // LIST builder: items must be RAW values (numbers for INT/BYTE, plain maps for COMPOUND)
  function list(t, items) { return { t: TAG.LIST, v: { t: t, items: items } }; }

  function writeValue(w, t, v) {
    switch (t) {
      case TAG.BYTE: w.i8(v); break;
      case TAG.SHORT: w.i16(v); break;
      case TAG.INT: w.i32(v); break;
      case TAG.LONG: w.i64(v); break;
      case TAG.FLOAT: w.f32(v); break;
      case TAG.DOUBLE: w.f64(v); break;
      case TAG.BYTE_ARRAY: { var n = v.length; w.i32(n); w.bytes(v); break; }
      case TAG.STRING: w.str(v); break;
      case TAG.LIST: {
        w.u8(v.t); w.i32(v.items.length);
        for (var i = 0; i < v.items.length; i++) writeValue(w, v.t, v.items[i]);
        break;
      }
      case TAG.COMPOUND: {
        for (var k in v) { if (!Object.prototype.hasOwnProperty.call(v, k)) continue; w.u8(v[k].t); w.str(k); writeValue(w, v[k].t, v[k].v); }
        w.u8(TAG.END);
        break;
      }
      case TAG.INT_ARRAY: { w.i32(v.length); for (var j = 0; j < v.length; j++) w.i32(v[j]); break; }
      case TAG.LONG_ARRAY: { w.i32(v.length); for (var m = 0; m < v.length; m++) w.i64(v[m]); break; }
      default: throw new Error('unsupported tag ' + t);
    }
  }

  function rootOf(obj) {
    // serialize root-level unnamed compound
    var w = new NbtWriter();
    w.u8(TAG.COMPOUND); w.u16(0);
    writeValue(w, TAG.COMPOUND, obj);
    var total = new Uint8Array(w.length), off = 0;
    for (var i = 0; i < w.chunks.length; i++) { total.set(w.chunks[i], off); off += w.chunks[i].length; }
    return total;
  }

  function NbtReader(bytes) {
    this.d = bytes; this.p = 0;
  }
  NbtReader.prototype.u8 = function () { return this.d[this.p++]; };
  NbtReader.prototype.view = function () { return new DataView(this.d.buffer, this.d.byteOffset, this.d.byteLength); };
  NbtReader.prototype.i16 = function () { var v = this.view().getInt16(this.p, true); this.p += 2; return v; };
  NbtReader.prototype.u16 = function () { var v = this.view().getUint16(this.p, true); this.p += 2; return v; };
  NbtReader.prototype.i32 = function () { var v = this.view().getInt32(this.p, true); this.p += 4; return v; };
  NbtReader.prototype.i64 = function () {
    var dv = this.view();
    var v;
    if (typeof BigInt === 'function') { v = dv.getBigInt64(this.p, true); }
    else { v = dv.getInt32(this.p, true) + dv.getInt32(this.p + 4, true) * 4294967296; }
    this.p += 8; return v;
  };
  NbtReader.prototype.f32 = function () { var v = this.view().getFloat32(this.p, true); this.p += 4; return v; };
  NbtReader.prototype.f64 = function () { var v = this.view().getFloat64(this.p, true); this.p += 8; return v; };
  NbtReader.prototype.str = function () {
    var n = this.u16(), s = '';
    for (var i = 0; i < n; i++) s += String.fromCharCode(this.d[this.p++]);
    try { return decodeURIComponent(escape(s)); } catch (e) { return s; }
  };
  NbtReader.prototype.readValue = function (t) {
    var start = this.p;
    switch (t) {
      case TAG.BYTE: var b = this.d[this.p++]; b = b > 127 ? b - 256 : b; return { t: t, v: b };
      case TAG.SHORT: return { t: t, v: this.i16() };
      case TAG.INT: return { t: t, v: this.i32() };
      case TAG.LONG: return { t: t, v: this.i64() };
      case TAG.FLOAT: return { t: t, v: this.f32() };
      case TAG.DOUBLE: return { t: t, v: this.f64() };
      case TAG.BYTE_ARRAY: { var n = this.i32(); var a = new Uint8Array(this.d.buffer.slice(this.d.byteOffset + this.p, this.d.byteOffset + this.p + n)); this.p += n; return { t: t, v: a }; }
      case TAG.STRING: return { t: t, v: this.str() };
      case TAG.LIST: {
        var et = this.u8(), n2 = this.i32(), items = [];
        for (var i = 0; i < n2; i++) items.push(this.readValue(et).v);
        return { t: t, v: { t: et, items: items } };
      }
      case TAG.COMPOUND: {
        var obj = {};
        while (true) {
          var nt = this.u8();
          if (nt === TAG.END) break;
          var name = this.str();
          obj[name] = this.readValue(nt);
        }
        return { t: t, v: obj };
      }
      case TAG.INT_ARRAY: { var n3 = this.i32(), arr = []; for (var j = 0; j < n3; j++) arr.push(this.i32()); return { t: t, v: arr }; }
      case TAG.LONG_ARRAY: { var n4 = this.i32(), arr2 = []; for (var k = 0; k < n4; k++) arr2.push(this.i64()); return { t: t, v: arr2 }; }
      default: throw new Error('bad tag ' + t + ' at offset ' + start);
    }
  };
  NbtReader.prototype.root = function () {
    var t = this.u8(), name = this.str();
    if (t !== TAG.COMPOUND) throw new Error('root is not a compound');
    return this.readValue(TAG.COMPOUND).v;
  };

  // ---------- mcstructure helpers ----------

  // Build the NBT object for a structure export (v1 format).
  // blocks: array (y-fastest? NO — x*(Y*Z)+y*Z+z) of {name, states:{k:{v,t}}} | null for empty
  function mcstructureObject(size, palette, layer0, layer1, blockPositionData) {
    var sizeList = list(TAG.INT, [size[0] | 0, size[1] | 0, size[2] | 0]);
    var paletteEntries = palette.map(function (p) {
      var states = {};
      Object.keys(p.states || {}).forEach(function (k) { states[k] = p.states[k]; });
      return {
        name: str(p.name),
        states: { t: TAG.COMPOUND, v: states },
        version: int(p.version)
      };
    });
    var bpEntries = blockPositionData || {};
    var bpData = {};
    Object.keys(bpEntries).forEach(function (k) { bpData[k] = bpEntries[k]; });
    return {
      format_version: int(1),
      size: sizeList,
      structure: {
        t: TAG.COMPOUND,
        v: {
          block_indices: list(TAG.LIST, [list(TAG.INT, layer0.slice()).v, list(TAG.INT, layer1.slice()).v]),
          entities: list(TAG.COMPOUND, []),
          palette: {
            t: TAG.COMPOUND,
            v: {
              default: {
                t: TAG.COMPOUND,
                v: {
                  block_palette: list(TAG.COMPOUND, paletteEntries),
                  block_position_data: { t: TAG.COMPOUND, v: bpData }
                }
              }
            }
          }
        }
      },
      structure_world_origin: list(TAG.INT, [0, 0, 0])
    };
  }

  function writeMcstructure(size, palette, layer0, layer1, blockPositionData) {
    return rootOf(mcstructureObject(size, palette, layer0, layer1, blockPositionData));
  }

  // Parse mcstructure bytes -> {size, blocks:[{name, states, version}|null...], blockPositionData, secondary:[{...}|null...]}
  function readMcstructure(bytes) {
    if (bytes.length > 256 * 1024 * 1024) throw new Error('file too large (256 MB ceiling — a .mcstructure beyond this is beyond what device memory can hold)');
    var reader = new NbtReader(bytes);
    var root = reader.root();
    var sizeArr = root.size && root.size.v && root.size.v.items ? root.size.v.items.slice() : null;
    if (!sizeArr) throw new Error('no size in mcstructure');
    var structure = root.structure && root.structure.v;
    if (!structure) throw new Error('no structure tag');
    var indices = structure.block_indices && structure.block_indices.v;
    if (!indices || !indices.items || indices.items.length < 1) throw new Error('no block_indices');
    var layers = indices.items.map(function (l) { return (l.items || []).slice(); });
    var paletteTag = structure.palette && structure.palette.v && structure.palette.v.default && structure.palette.v.default.v;
    if (!paletteTag) throw new Error('no palette');
    var palette = paletteTag.block_palette.v.items.map(function (entry) {
      var states = {};
      var sv = entry.states && entry.states.v;
      if (sv) Object.keys(sv).forEach(function (k) { states[k] = sv[k]; });
      return { name: entry.name.v, states: states, version: entry.version ? entry.version.v : 17959425 };
    });
    var blockPositionData = (paletteTag.block_position_data && paletteTag.block_position_data.v) ? paletteTag.block_position_data.v : {};
    function layerToBlocks(layer) {
      return layer.map(function (idx) { return (idx === undefined || idx < 0) ? null : (palette[idx] || null); });
    }
    var out = {
      size: sizeArr,
      blocks: layerToBlocks(layers[0]),
      secondary: layers.length > 1 ? layerToBlocks(layers[1]) : null,
      blockPositionData: blockPositionData,
      formatVersion: root.format_version ? root.format_version.v : 1
    };
    return out;
  }

  global.NBT = {
    TAG: TAG,
    compound: compound, list: list, int: int, byte: byte, str: str,
    rootOf: rootOf,
    writeMcstructure: writeMcstructure,
    readMcstructure: readMcstructure,
    NbtReader: NbtReader,
    NbtWriter: NbtWriter
  };
})(typeof window !== 'undefined' ? window : globalThis);
