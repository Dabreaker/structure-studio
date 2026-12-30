/* Structure Studio — data model: sparse voxel grid, layers, undo/redo, export/import. */
(function (global) {
  'use strict';

  // No structural size caps: the editor handles any positive integer dimensions
  // (limited only by device memory). .mcstructure stores sizes as int32, so the
  // only ceiling is the file format itself (checked at import time).

  function key(x, y, z) { return x + ',' + y + ',' + z; }
  function parseKey(k) { var p = k.split(','); return [+p[0], +p[1], +p[2]]; }

  var PALETTE_VERSION = 18499075; // 1.26.70.3 packed (overridable at boot from manifest.json)

  var state = {
    size: { x: 32, y: 32, z: 32 },
    cells: new Map(),          // key -> {id, states, layer, water, bp?}
    layers: [{ id: 1, name: 'Layer 1', visible: true, locked: false }],
    nextLayerId: 2,
    activeLayerId: 1,
    undoStack: [],
    redoStack: [],
    listeners: []
  };

  function emit(what, detail) {
    for (var i = 0; i < state.listeners.length; i++) {
      try { state.listeners[i](what, detail); } catch (e) { console.error(e); }
    }
  }

  function inBounds(x, y, z) {
    return x >= 0 && y >= 0 && z >= 0 && x < state.size.x && y < state.size.y && z < state.size.z;
  }
  function getCell(x, y, z) {
    if (!inBounds(x, y, z)) return null;
    return state.cells.get(key(x, y, z)) || null;
  }
  function isSolid(x, y, z) { return !!getCell(x, y, z); }
  function cellCount() { return state.cells.size; }
  function shortName(id) { return String(id).replace(/^minecraft:/, ''); }

  function cloneStates(s) {
    var out = {};
    if (!s) return out;
    for (var k in s) if (Object.prototype.hasOwnProperty.call(s, k)) out[k] = s[k];
    return out;
  }
  function getCellLayer(cell) {
    if (!cell) return null;
    return state.layers.find(function (l) { return l.id === cell.layer; }) || null;
  }

  // ---------------- atomic edit + undo ----------------
  function atomicEdit(label, fn) {
    var before = new Map();
    var api = {
      set: function (x, y, z, cell) {
        if (!inBounds(x, y, z)) return;
        var k = key(x, y, z);
        var lyr = cell ? getCellLayer(cell) : null;
        if (cell && lyr && lyr.locked) return;
        if (!before.has(k)) before.set(k, state.cells.get(k) || null);
        if (cell) {
          var rec = { id: cell.id, states: cloneStates(cell.states), layer: cell.layer, water: !!cell.water };
          if (cell.bp) rec.bp = cell.bp;
          state.cells.set(k, rec);
        } else {
          state.cells.delete(k);
        }
      }
    };
    fn(api);

    var changes = [];
    before.forEach(function (b, k) {
      var a = state.cells.get(k) || null;
      if (JSON.stringify(b) !== JSON.stringify(a)) changes.push({ key: k, before: b, after: a });
    });
    if (changes.length) {
      state.undoStack.push({ label: label, changes: changes });
      if (state.undoStack.length > 100) state.undoStack.shift();
      state.redoStack.length = 0;
      emit('cells');
    }
    return changes.length;
  }

  function undo() {
    var cmd = state.undoStack.pop();
    if (!cmd) return false;
    for (var i = cmd.changes.length - 1; i >= 0; i--) {
      var c = cmd.changes[i];
      if (c.before) state.cells.set(c.key, c.before); else state.cells.delete(c.key);
    }
    state.redoStack.push(cmd);
    emit('cells');
    return true;
  }
  function redo() {
    var cmd = state.redoStack.pop();
    if (!cmd) return false;
    for (var i = 0; i < cmd.changes.length; i++) {
      var c = cmd.changes[i];
      if (c.after) state.cells.set(c.key, c.after); else state.cells.delete(c.key);
    }
    state.undoStack.push(cmd);
    emit('cells');
    return true;
  }

  function cellOf(blockId, states) {
    return { id: blockId, states: cloneStates(states || {}), layer: state.activeLayerId, water: false };
  }

  // ---------------- edits ----------------
  function setBlock(x, y, z, blockId, states) {
    return atomicEdit('Place ' + shortName(blockId || 'air'), function (api) {
      api.set(x, y, z, blockId ? cellOf(blockId, states) : null);
    });
  }

  function fillRegion(x0, y0, z0, x1, y1, z1, blockId, states, mode) {
    var minx = Math.min(x0, x1), maxx = Math.max(x0, x1);
    var miny = Math.min(y0, y1), maxy = Math.max(y0, y1);
    var minz = Math.min(z0, z1), maxz = Math.max(z0, z1);
    return atomicEdit('Fill', function (api) {
      for (var x = minx; x <= maxx; x++)
        for (var y = miny; y <= maxy; y++)
          for (var z = minz; z <= maxz; z++) {
            var onShell = (x === minx || x === maxx || y === miny || y === maxy || z === minz || z === maxz);
            var onWall = (x === minx || x === maxx || z === minz || z === maxz);
            var place = true;
            switch (mode || 'fill') {
              case 'fill': place = true; break;
              case 'hollow': case 'outline': place = onShell; break;
              case 'walls': place = onWall; break;
              case 'floor': place = (y === miny); break;
              case 'roof': place = (y === maxy); break;
            }
            if (place) api.set(x, y, z, cellOf(blockId, states));
          }
    });
  }

  function lineRegion(x0, y0, z0, x1, y1, z1, blockId, states) {
    return atomicEdit('Line', function (api) {
      var steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), Math.abs(z1 - z0));
      for (var s = 0; s <= steps; s++) {
        var t = steps === 0 ? 0 : s / steps;
        api.set(Math.round(x0 + (x1 - x0) * t),
                Math.round(y0 + (y1 - y0) * t),
                Math.round(z0 + (z1 - z0) * t),
                cellOf(blockId, states));
      }
    });
  }

  function sphereRegion(x0, y0, z0, x1, y1, z1, blockId, states, filled) {
    var minx = Math.min(x0, x1), maxx = Math.max(x0, x1);
    var miny = Math.min(y0, y1), maxy = Math.max(y0, y1);
    var minz = Math.min(z0, z1), maxz = Math.max(z0, z1);
    var cx = (minx + maxx) / 2, cy = (miny + maxy) / 2, cz = (minz + maxz) / 2;
    var r = Math.max(maxx - minx, maxy - miny, maxz - minz) / 2;
    return atomicEdit(filled ? 'Filled sphere' : 'Hollow sphere', function (api) {
      for (var x = Math.floor(cx - r); x <= Math.ceil(cx + r); x++)
        for (var y = Math.floor(cy - r); y <= Math.ceil(cy + r); y++)
          for (var z = Math.floor(cz - r); z <= Math.ceil(cz + r); z++) {
            var d = Math.sqrt((x - cx) * (x - cx) + (y - cy) * (y - cy) + (z - cz) * (z - cz));
            var place = filled ? (d <= r + 0.5) : (d <= r + 0.5 && d >= r - 0.5);
            if (place) api.set(x, y, z, cellOf(blockId, states));
          }
    });
  }

  function regionCells(region) {
    var items = [];
    for (var x = region.min[0]; x <= region.max[0]; x++)
      for (var y = region.min[1]; y <= region.max[1]; y++)
        for (var z = region.min[2]; z <= region.max[2]; z++) {
          var c = getCell(x, y, z);
          if (c) items.push({ x: x, y: y, z: z, cell: c });
        }
    return items;
  }

  function replaceBlocks(fromId, toId, toStates, region) {
    var r = region || { min: [0, 0, 0], max: [state.size.x - 1, state.size.y - 1, state.size.z - 1] };
    var items = [];
    for (var x = r.min[0]; x <= r.max[0]; x++)
      for (var y = r.min[1]; y <= r.max[1]; y++)
        for (var z = r.min[2]; z <= r.max[2]; z++) {
          var c = getCell(x, y, z);
          if (!c) continue;
          if (fromId && c.id !== fromId) continue;
          items.push({ x: x, y: y, z: z, cell: c });
        }
    return atomicEdit('Replace', function (api) {
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        api.set(it.x, it.y, it.z, { id: toId, states: cloneStates(toStates || {}), layer: it.cell.layer, water: it.cell.water, bp: it.cell.bp });
      }
    });
  }

  function deleteInRegion(region) {
    var items = regionCells(region);
    return atomicEdit('Delete selection', function (api) {
      for (var i = 0; i < items.length; i++) {
        var li = getCellLayer(items[i].cell); if (li && li.locked) continue;
        api.set(items[i].x, items[i].y, items[i].z, null);
      }
    });
  }

  function setWaterlogged(x, y, z, flag) {
    var c = getCell(x, y, z);
    if (!c) return 0;
    var value = (flag === undefined) ? !c.water : !!flag;
    if (value === !!c.water) return 0;
    return atomicEdit(value ? 'Waterlog block' : 'Unwaterlog block', function (api) {
      var cell = { id: c.id, states: cloneStates(c.states), layer: c.layer, water: value };
      if (c.bp) cell.bp = c.bp;
      api.set(x, y, z, cell);
    });
  }

  // One undoable edit for a whole list of cell writes (play-mode paste from clipboard).
  function applyCells(cellList, label) {
    return atomicEdit(label || 'Paste', function (api) {
      for (var i = 0; i < cellList.length; i++) {
        var c = cellList[i];
        if (!inBounds(c.x | 0, c.y | 0, c.z | 0)) continue;
        api.set(c.x | 0, c.y | 0, c.z | 0, { id: c.id, states: cloneStates(c.states || {}), layer: state.activeLayerId, water: !!c.water });
      }
    });
  }

  function fillInRegion(region, blockId, states) {
    return atomicEdit('Fill selection', function (api) {
      for (var x = region.min[0]; x <= region.max[0]; x++)
        for (var y = region.min[1]; y <= region.max[1]; y++)
          for (var z = region.min[2]; z <= region.max[2]; z++)
            api.set(x, y, z, cellOf(blockId, states));
    });
  }

  function transformRegion(region, kind, label) {
    var items = regionCells(region);
    var cx = (region.min[0] + region.max[0]) / 2, cz = (region.min[2] + region.max[2]) / 2;
    var mapped = items.map(function (it) {
      var nx = it.x, ny = it.y, nz = it.z;
      if (kind === 'rotCW') { nx = Math.round(cx + (it.z - cz)); nz = Math.round(cz - (it.x - cx)); }
      else if (kind === 'rotCCW') { nx = Math.round(cx - (it.z - cz)); nz = Math.round(cz + (it.x - cx)); }
      else if (kind === 'mirrorX') { nx = region.max[0] - (it.x - region.min[0]); }
      else if (kind === 'mirrorZ') { nz = region.max[2] - (it.z - region.min[2]); }
      return { src: it, nx: nx, ny: ny, nz: nz };
    });
    return atomicEdit(label || 'Transform selection', function (api) {
      for (var i = 0; i < items.length; i++) {
        var li = getCellLayer(items[i].cell); if (li && li.locked) continue;
        api.set(items[i].x, items[i].y, items[i].z, null);
      }
      for (var j = 0; j < mapped.length; j++) {
        var m = mapped[j];
        if (!inBounds(m.nx, m.ny, m.nz)) continue;
        var lyr = getCellLayer(m.src.cell); if (lyr && lyr.locked) continue;
        api.set(m.nx, m.ny, m.nz, m.src.cell);
      }
    });
  }

  function moveRegion(region, ddx, ddy, ddz) {
    var items = regionCells(region);
    return atomicEdit('Move selection', function (api) {
      for (var i = 0; i < items.length; i++) {
        var li = getCellLayer(items[i].cell); if (li && li.locked) continue;
        api.set(items[i].x, items[i].y, items[i].z, null);
      }
      for (var j = 0; j < items.length; j++) {
        var nx = items[j].x + ddx, ny = items[j].y + ddy, nz = items[j].z + ddz;
        if (!inBounds(nx, ny, nz)) continue;
        var lyr = getCellLayer(items[j].cell); if (lyr && lyr.locked) continue;
        api.set(nx, ny, nz, items[j].cell);
      }
    });
  }

  function copyRegionTo(region, ddx, ddy, ddz) {
    var items = regionCells(region);
    return atomicEdit('Duplicate selection', function (api) {
      for (var i = 0; i < items.length; i++) {
        var nx = items[i].x + ddx, ny = items[i].y + ddy, nz = items[i].z + ddz;
        if (!inBounds(nx, ny, nz)) continue;
        api.set(nx, ny, nz, items[i].cell);
      }
    });
  }

  // ---------------- layers ----------------
  function addLayer(name) {
    var id = state.nextLayerId++;
    state.layers.push({ id: id, name: name || ('Layer ' + id), visible: true, locked: false });
    emit('layers');
    return id;
  }
  function removeLayer(id) {
    if (state.layers.length <= 1) return false;
    state.layers = state.layers.filter(function (l) { return l.id !== id; });
    if (state.activeLayerId === id) state.activeLayerId = state.layers[0].id;
    state.cells.forEach(function (c) { if (c.layer === id) c.layer = state.layers[0].id; });
    emit('layers'); emit('cells');
    return true;
  }
  function renameLayer(id, name) {
    var l = state.layers.find(function (x) { return x.id === id; });
    if (l && name && name.trim()) { l.name = name.trim().slice(0, 48); emit('layers'); }
  }
  function toggleLayerVisible(id) {
    var l = state.layers.find(function (x) { return x.id === id; });
    if (l) { l.visible = !l.visible; emit('layers'); emit('cells'); }
  }
  function toggleLayerLocked(id) {
    var l = state.layers.find(function (x) { return x.id === id; });
    if (l) { l.locked = !l.locked; emit('layers'); }
  }
  function assignLayerToRegion(region, id) {
    if (!state.layers.some(function (l) { return l.id === id; })) return 0;
    var items = regionCells(region);
    return atomicEdit('Assign layer', function (api) {
      for (var i = 0; i < items.length; i++)
        api.set(items[i].x, items[i].y, items[i].z, { id: items[i].cell.id, states: items[i].cell.states, layer: id, water: items[i].cell.water, bp: items[i].cell.bp });
    });
  }

  function setActiveLayer(id) {
    if (state.layers.some(function (l) { return l.id === id; })) { state.activeLayerId = id; emit('layers'); }
  }

  // ---------------- selection ----------------
  function regionOf(a, b) {
    return {
      min: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])],
      max: [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])]
    };
  }

  // ---------------- export / import ----------------
  function flatIndex(x, y, z) { return x * (state.size.y * state.size.z) + y * state.size.z + z; }

  function exportMcstructure() {
    var dims = state.size.x * state.size.y * state.size.z;
    var palette = [{ name: 'minecraft:air', states: {}, version: PALETTE_VERSION }];
    var paletteIndex = new Map();
    var layer0 = new Int32Array(dims); // zeros by default
    var layer1 = new Int32Array(dims).fill(-1);
    var bp = {};

    function paletteFor(cell) {
      var keyObj = {};
      for (var k in cell.states) if (Object.prototype.hasOwnProperty.call(cell.states, k)) keyObj[k] = cell.states[k];
      var sig = cell.id + '|' + JSON.stringify(keyObj);
      var hit = paletteIndex.get(sig);
      if (hit !== undefined) return hit;
      var states = {};
      for (var name in keyObj) {
        var v = keyObj[name];
        if (typeof v === 'boolean') states[name] = { t: 1, v: v ? 1 : 0 };
        else if (typeof v === 'number') states[name] = Number.isInteger(v) ? { t: 3, v: v } : { t: 5, v: v };
        else states[name] = { t: 8, v: String(v) };
      }
      paletteIndex.set(sig, palette.length);
      palette.push({ name: cell.id, states: states, version: PALETTE_VERSION });
      return paletteIndex.get(sig);
    }

    state.cells.forEach(function (c, k) {
      var p = parseKey(k);
      var i = flatIndex(p[0], p[1], p[2]);
      layer0[i] = paletteFor(c);
      if (c.water && c.id !== 'minecraft:water') {
        layer1[i] = paletteFor({ id: 'minecraft:water', states: { liquid_depth: 0 } });
      }
      if (c.bp) bp[String(i)] = c.bp;
    });

    return NBT.writeMcstructure([state.size.x, state.size.y, state.size.z], palette, layer0, layer1, bp);
  }

  function importMcstructure(bytes) {
    var parsed = NBT.readMcstructure(bytes);
    var size = { x: parsed.size[0], y: parsed.size[1], z: parsed.size[2] };
    var maxCell = 67108864; // 256 MB import ceiling ÷ 4 bytes per layer-0 int — also bounds the index loop
    if (!isFinite(size.x) || !isFinite(size.y) || !isFinite(size.z) ||
        size.x < 1 || size.y < 1 || size.z < 1 ||
        size.x > maxCell || size.y > maxCell || size.z > maxCell ||
        size.x * size.y * size.z > maxCell) {
      throw new Error('Structure is ' + size.x + 'x' + size.y + 'x' + size.z + ' — larger than the 2²⁶-block (256 MB) safety limit for .mcstructure imports');
    }
    // apply import as one undoable edit (allows undo of a bad import)
    atomicEdit('Import structure', function (api) {
      Array.from(state.cells.keys()).forEach(function (k) {
        var p = parseKey(k); api.set(p[0], p[1], p[2], null);
      });
      state.size = size;
      var total = size.x * size.y * size.z;
      for (var idx = 0; idx < total; idx++) {
        var b = parsed.blocks[idx];
        var s2 = parsed.secondary ? parsed.secondary[idx] : null;
        if (!b && !s2) continue;
        var block = b && b.name !== 'minecraft:air' ? b
                  : (s2 && s2.name === 'minecraft:water' ? s2 : null);
        if (!block) continue;
        var x = Math.floor(idx / (size.y * size.z));
        var rem = idx - x * size.y * size.z;
        var y = Math.floor(rem / size.z);
        var z = rem - y * size.z;
        var states = {};
        for (var k2 in block.states) {
          var v = block.states[k2];
          states[k2] = (v.t === 1) ? !!v.v : v.v;
        }
        var waterlogged = !!(s2 && s2.name === 'minecraft:water' && block.name !== 'minecraft:water');
        var cell = { id: block.name, states: states, layer: 1, water: waterlogged };
        var bpd = parsed.blockPositionData && parsed.blockPositionData[String(idx)];
        if (bpd) cell.bp = bpd;
        api.set(x, y, z, cell);
      }
    });
    state.undoStack.length = 0; // undo of a 10k-block import is confusing; keep snapshot simple
    state.redoStack.length = 0;
    emit('cells'); emit('size');
    return size;
  }

  function resize(nx, ny, nz) {
    if (!isFinite(nx) || !isFinite(ny) || !isFinite(nz)) return; // ignore non-numeric input
    nx = Math.max(1, Math.floor(nx));
    ny = Math.max(1, Math.floor(ny));
    nz = Math.max(1, Math.floor(nz));
    if (nx === state.size.x && ny === state.size.y && nz === state.size.z) return;
    atomicEdit('Resize structure', function (api) {
      if (nx < state.size.x || ny < state.size.y || nz < state.size.z) {
        Array.from(state.cells.keys()).forEach(function (k) {
          var p = parseKey(k);
          if (p[0] >= nx || p[1] >= ny || p[2] >= nz) api.set(p[0], p[1], p[2], null);
        });
      }
    });
    state.size = { x: nx, y: ny, z: nz };
    emit('size'); emit('cells');
  }

  function clearAll() {
    return atomicEdit('Clear structure', function (api) {
      Array.from(state.cells.keys()).forEach(function (k) {
        var p = parseKey(k); api.set(p[0], p[1], p[2], null);
      });
    });
  }

  // Play mode: set world bounds to the playable world's dimensions (Bedrock allows 64×384×64;
  // we use 64×48×64). Callers generate into the world via bulkLoad().
  function setWorldBounds(nx, ny, nz) {
    state.size = { x: Math.max(1, nx | 0), y: Math.max(1, ny | 0), z: Math.max(1, nz | 0) };
    state.undoStack.length = 0;
    state.redoStack.length = 0;
    emit('size');
  }

  // One-shot world fill (terrain gen): a single undoable-looking edit, then the undo
  // stack is dropped so a 70k-cell generation doesn't poison history.
  function bulkLoad(cellList) {
    atomicEdit('Generate world', function (api) {
      for (var i = 0; i < cellList.length; i++) {
        var c = cellList[i];
        api.set(c.x, c.y, c.z, { id: c.id, states: c.states || {}, layer: 1, water: !!c.water });
      }
    });
    state.undoStack.length = 0;
    state.redoStack.length = 0;
    emit('cells');
  }

  // ---------------- local save/load (sparse JSON) ----------------
  function serialize() {
    var obj = { v: 1, size: state.size, layers: state.layers, nextLayerId: state.nextLayerId,
                activeLayerId: state.activeLayerId, cells: [] };
    state.cells.forEach(function (c, k) {
      obj.cells.push({ k: k, id: c.id, s: c.states, l: c.layer, w: c.water ? 1 : 0, bp: c.bp || null });
    });
    return JSON.stringify(obj);
  }
  function deserialize(json) {
    var obj = JSON.parse(json);
    if (!obj || !obj.size) throw new Error('not a Structure Studio save');
    atomicEdit('Load save', function (api) {
      Array.from(state.cells.keys()).forEach(function (k) {
        var p = parseKey(k); api.set(p[0], p[1], p[2], null);
      });
      state.size = { x: obj.size.x | 0, y: obj.size.y | 0, z: obj.size.z | 0 };
      state.layers = (obj.layers && obj.layers.length) ? obj.layers : [{ id: 1, name: 'Layer 1', visible: true, locked: false }];
      state.nextLayerId = obj.nextLayerId || (state.layers.length + 1);
      state.activeLayerId = obj.activeLayerId || state.layers[0].id;
      (obj.cells || []).forEach(function (e) {
        var p = parseKey(e.k);
        var cell = { id: e.id, states: e.s || {}, layer: e.l || 1, water: !!e.w };
        if (e.bp) cell.bp = e.bp;
        api.set(p[0], p[1], p[2], cell);
      });
    });
    state.undoStack.length = 0; state.redoStack.length = 0;
    emit('cells'); emit('layers'); emit('size');
  }

  global.Store = {
    get size() { return state.size; },
    get cells() { return state.cells; },
    get layers() { return state.layers; },
    get activeLayerId() { return state.activeLayerId; },
    canUndo: function () { return state.undoStack.length > 0; },
    canRedo: function () { return state.redoStack.length > 0; },
    undoLabel: function () { return state.undoStack.length ? state.undoStack[state.undoStack.length - 1].label : null; },
    redoLabel: function () { return state.redoStack.length ? state.redoStack[state.redoStack.length - 1].label : null; },
    on: function (fn) { state.listeners.push(fn); },
    getCell: getCell, isSolid: isSolid, cellCount: cellCount,
    key: key, parseKey: parseKey, inBounds: inBounds,
    undo: undo, redo: redo,
    setBlock: setBlock,
    fillRegion: fillRegion, lineRegion: lineRegion, sphereRegion: sphereRegion, applyCells: applyCells,
    replaceBlocks: replaceBlocks, deleteInRegion: deleteInRegion, fillInRegion: fillInRegion,
    transformRegion: transformRegion, moveRegion: moveRegion, copyRegionTo: copyRegionTo, setWaterlogged: setWaterlogged,
    regionCells: regionCells,
    setActiveLayer: setActiveLayer, addLayer: addLayer, removeLayer: removeLayer,
    renameLayer: renameLayer, toggleLayerVisible: toggleLayerVisible, toggleLayerLocked: toggleLayerLocked,
    assignLayerToRegion: assignLayerToRegion,
    resize: resize, clearAll: clearAll, setWorldBounds: setWorldBounds, bulkLoad: bulkLoad,
    serialize: serialize, deserialize: deserialize,
    exportMcstructure: exportMcstructure, importMcstructure: importMcstructure,
    setPaletteVersion: function (v) { if (v && isFinite(v)) PALETTE_VERSION = v | 0; },
    regionOf: regionOf,
    shortName: shortName
  };
})(typeof window !== 'undefined' ? window : globalThis);
