/* Structure Studio — DOM UI: tool rail, palette, layers, dialogs, toasts. */
(function (global) {
  'use strict';

  var $ = function (sel) { return document.querySelector(sel); };
  var $$ = function (sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); };

  function toast(msg, isError) {
    var el = document.createElement('div');
    el.className = 'toast' + (isError ? ' error' : '');
    el.textContent = msg;
    $('#toast-wrap').appendChild(el);
    setTimeout(function () {
      el.style.opacity = '0'; el.style.transform = 'translateY(8px)';
      setTimeout(function () { el.remove(); }, 220);
    }, isError ? 4200 : 2400);
  }

  // ══════════ tool rail ══════════
  var TOOLS = [
    { id: 'place', key: '1', name: 'Place', hint: 'Place selected block on a face',
      svg: '<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M12 22V12M3.3 7 12 12l8.7-5M12 12v10" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><circle cx="19.5" cy="4.5" r="2.6" fill="currentColor"/>' },
    { id: 'erase', key: '2', name: 'Erase', hint: 'Remove blocks',
      svg: '<path d="M20 20H8L3.5 15.5a2 2 0 0 1 0-2.8l8.3-8.3a2 2 0 0 1 2.8 0l6 6a2 2 0 0 1 0 2.8L14 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M13.5 6.5l5 5" stroke="currentColor" stroke-width="1.8"/>' },
    { id: 'fill', key: '3', name: 'Fill box', hint: 'Drag two corners to fill a box',
      svg: '<rect x="3" y="3" width="18" height="18" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-dasharray="4 3"/><rect x="8" y="8" width="8" height="8" fill="currentColor" opacity=".75"/>' },
    { id: 'line', key: '4', name: 'Line', hint: 'Drag between two points to draw a line',
      svg: '<circle cx="5" cy="19" r="2.2" fill="currentColor"/><circle cx="19" cy="5" r="2.2" fill="currentColor"/><path d="M5 19 19 5" stroke="currentColor" stroke-width="2" stroke-dasharray="1 4" stroke-linecap="round"/>' },
    { id: 'sphere', key: '5', name: 'Sphere', hint: 'Drag two corners to make a sphere',
      svg: '<circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.8"/><ellipse cx="12" cy="12" rx="8.5" ry="3.4" fill="none" stroke="currentColor" stroke-width="1.3" opacity=".8"/><path d="M12 3.5v17" stroke="currentColor" stroke-width="1.3" opacity=".8"/>' },
    { id: 'select', key: '6', name: 'Select', hint: 'Drag a box selection',
      svg: '<path d="M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>' },
    { id: 'move', key: '7', name: 'Move', hint: 'Drag the selection to move it',
      svg: '<path d="M12 2v20M2 12h20" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="m12 2-3 3m3-3 3 3M12 22l-3-3m3 3 3-3M2 12l3-3m-3 3 3 3M22 12l-3-3m3 3-3 3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' },
    { id: 'replace', key: '8', name: 'Replace', hint: 'Click a block to replace every block of its type',
      svg: '<path d="M7 4 3 8l4 4M3 8h13M17 12l4 4-4 4M21 16H8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>' },
    { id: 'eyedropper', key: '9', name: 'Eyedropper', hint: 'Pick a block from the world',
      svg: '<path d="m14.5 5.5 4 4L8 20H4v-4z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="m12.5 7.5 4 4M12 4l2-2 6 6-2 2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>' }
  ];

  function buildRail() {
    var rail = $('#rail');
    rail.innerHTML = '';
    TOOLS.forEach(function (t) {
      var b = document.createElement('button');
      b.className = 'tool-btn';
      b.dataset.tool = t.id;
      b.title = t.name + ' — ' + t.hint + '  [' + t.key + ']';
      b.setAttribute('aria-label', t.name);
      b.innerHTML = '<svg viewBox="0 0 24 24">' + t.svg + '</svg><span class="tool-key">' + t.key + '</span>';
      b.addEventListener('click', function () { global.Editor && global.Editor.setTool(t.id); });
      rail.appendChild(b);
    });
  }
  function setActiveTool(id) {
    $$('.tool-btn').forEach(function (b) { b.classList.toggle('active', b.dataset.tool === id); });
    $('#status-tool').textContent = (TOOLS.find(function (t) { return t.id === id; }) || {}).name || id;
  }

  // ══════════ block palette ══════════
  var catalog = [];
  var catalogById = {};
  var atlasImg = null;
  var atlasMeta = null;
  var favorites = loadJSON('ss-favorites', []);
  var recents = loadJSON('ss-recents', []);
  var filterMode = 'all';
  var searchText = '';

  function loadJSON(k, dflt) {
    try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : dflt; } catch (e) { return dflt; }
  }
  function saveJSON(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }

  function initPalette(cat, atlasJson, img) {
    catalog = cat;
    catalogById = {};
    catalog.forEach(function (b) { catalogById[b.id] = b; });
    atlasMeta = atlasJson;
    atlasImg = img;
    $('#palette-loading') && $('#palette-loading').remove();
    $('#palette-search').placeholder = 'Search ' + catalog.length.toLocaleString() + ' blocks…';
    renderGrid();
  }

  function visibleBlocks() {
    var q = searchText.trim().toLowerCase();
    return catalog.filter(function (b) {
      if (filterMode === 'favorites' && favorites.indexOf(b.id) < 0) return false;
      if (filterMode === 'recent' && recents.indexOf(b.id) < 0) return false;
      if (!q) return true;
      return b.name.toLowerCase().indexOf(q) >= 0 || b.id.toLowerCase().indexOf(q) >= 0 ||
             b.id.replace('minecraft:', '').indexOf(q) >= 0;
    });
  }

  function renderGrid() {
    var grid = $('#palette-grid');
    grid.innerHTML = '';
    var list = visibleBlocks();
    $('#palette-count').textContent = list.length + ' shown';
    var frag = document.createDocumentFragment();
    var limit = 600; // keep DOM light; search narrows further
    list.slice(0, limit).forEach(function (b) { frag.appendChild(makeTile(b)); });
    grid.appendChild(frag);
    if (list.length > limit) {
      var more = document.createElement('div');
      more.style.cssText = 'grid-column:1/-1;text-align:center;color:var(--txt-dim);font-size:11px;padding:8px';
      more.textContent = '+' + (list.length - limit) + ' more — refine the search';
      grid.appendChild(more);
    }
    syncSelectedTile();
  }

  function makeTile(b) {
    var tile = document.createElement('button');
    tile.className = 'block-tile';
    tile.dataset.id = b.id;
    tile.title = b.name + '  (' + b.id + ')';
    var canvas = document.createElement('canvas');
    canvas.width = 48; canvas.height = 40;
    drawBlockIcon(canvas, b);
    var name = document.createElement('span');
    name.className = 'tile-name';
    name.textContent = b.name;
    var star = document.createElement('span');
    star.className = 'tile-star' + (favorites.indexOf(b.id) >= 0 ? ' on' : '');
    star.innerHTML = '★';
    star.title = 'Toggle favorite';
    star.addEventListener('click', function (ev) {
      ev.stopPropagation();
      var i = favorites.indexOf(b.id);
      if (i >= 0) favorites.splice(i, 1); else favorites.unshift(b.id);
      favorites = favorites.slice(0, 200);
      saveJSON('ss-favorites', favorites);
      star.classList.toggle('on');
      if (filterMode === 'favorites') renderGrid();
    });
    tile.appendChild(star);
    tile.appendChild(canvas);
    tile.appendChild(name);
    tile.addEventListener('click', function () { selectBlock(b.id); });
    return tile;
  }

  function syncSelectedTile() {
    var cur = global.Editor && global.Editor.selectedBlock;
    $$('.block-tile').forEach(function (t) { t.classList.toggle('selected', t.dataset.id === cur); });
  }

  // ---- isometric icon painter (affine texture mapping onto parallelograms) ----
  var FACE_TINT = { top: 1.0, left: 0.78, right: 0.6 };
  function drawParallelogram(ctx, atlasImg, srcRect, p00, p10, p01, tint) {
    // map srcRect's unit square (sx,sy)->s1x,sy ; (sx,sy+sh)->s0x,s1y onto dest parallelogram
    var sx = srcRect.sx, sy = srcRect.sy, sw = srcRect.sw, sh = srcRect.sh;
    var s0x = sx, s0y = sy, s1x = sx + sw, s1y = sy, s2x = sx, s2y = sy + sh;
    var p0x = p00[0], p0y = p00[1], p1x = p10[0], p1y = p10[1], p2x = p01[0], p2y = p01[1];
    var den = (s1x - s0x) * (s2y - s0y) - (s2x - s0x) * (s1y - s0y);
    if (Math.abs(den) < 1e-8) return;
    var a = ((p1x - p0x) * (s2y - s0y) - (p2x - p0x) * (s1y - s0y)) / den;
    var b = ((p1y - p0y) * (s2y - s0y) - (p2y - p0y) * (s1y - s0y)) / den;
    var c = ((p2x - p0x) * (s1x - s0x) - (p1x - p0x) * (s2x - s0x)) / den;
    var d = ((p2y - p0y) * (s1x - s0x) - (p1y - p0y) * (s2x - s0x)) / den;
    var e = p0x - a * s0x - c * s0y;
    var f = p0y - b * s0x - d * s0y;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(p00[0], p00[1]); ctx.lineTo(p10[0], p10[1]);
    ctx.lineTo(p10[0] + (p01[0] - p00[0]), p10[1] + (p01[1] - p00[1]));
    ctx.lineTo(p01[0], p01[1]);
    ctx.closePath();
    ctx.clip();
    ctx.setTransform(a, b, c, d, e, f);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(atlasImg, sx, sy, sw, sh, sx, sy, sw, sh);
    ctx.restore();
    // shading overlay with the same parallelogram path
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(p00[0], p00[1]); ctx.lineTo(p10[0], p10[1]);
    ctx.lineTo(p10[0] + (p01[0] - p00[0]), p10[1] + (p01[1] - p00[1]));
    ctx.lineTo(p01[0], p01[1]);
    ctx.closePath();
    ctx.fillStyle = 'rgba(0,0,0,' + (1 - tint) + ')';
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = 'rgba(0,0,0,.4)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(p00[0], p00[1]); ctx.lineTo(p10[0], p10[1]);
    ctx.lineTo(p10[0] + (p01[0] - p00[0]), p10[1] + (p01[1] - p00[1]));
    ctx.lineTo(p01[0], p01[1]);
    ctx.closePath();
    ctx.stroke();
  }

  function drawBlockIcon(canvas, b) {
    var ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = false;
    if (!atlasImg || !atlasMeta) {
      ctx.fillStyle = '#5a6b50'; ctx.fillRect(8, 6, 32, 30);
      return;
    }
    var blockAtlas = atlasMeta.blocks[b.id];
    if (blockAtlas && blockAtlas.render === 'invisible') {
      // light/void block — draw a sun glyph
      ctx.strokeStyle = '#ffd75e';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(24, 18, 6.5, 0, Math.PI * 2); ctx.stroke();
      ctx.lineWidth = 1.6;
      for (var r = 0; r < 8; r++) {
        var a = (Math.PI / 4) * r;
        ctx.beginPath();
        ctx.moveTo(24 + Math.cos(a) * 9.5, 18 + Math.sin(a) * 9.5);
        ctx.lineTo(24 + Math.cos(a) * 13.5, 18 + Math.sin(a) * 13.5);
        ctx.stroke();
      }
      return;
    }
    var faces = (blockAtlas && blockAtlas.faces) || {};
    function cellSrc(faceName) {
      var idx = faces[faceName];
      if (idx === undefined || idx === null) idx = (faces.up != null) ? faces.up : 0;
      var col = idx % atlasMeta.cols, row = Math.floor(idx / atlasMeta.cols);
      return { sx: col * atlasMeta.cell + atlasMeta.pad, sy: row * atlasMeta.cell + atlasMeta.pad, sw: atlasMeta.tile, sh: atlasMeta.tile };
    }
    var shape = (blockAtlas && blockAtlas.shape) || b.shape || 'cube';
    var cx = 24;

    if (shape === 'cross') {
      drawParallelogram(ctx, atlasImg, cellSrc('north'), [10, 6], [15, 3], [10, 32], 0.95);
      drawParallelogram(ctx, atlasImg, cellSrc('north'), [38, 6], [33, 3], [38, 32], 0.65);
      return;
    }
    var upSrc = cellSrc('up'), leftSrc = cellSrc('south'), rightSrc = cellSrc('east');
    var yScale = 1, plate = false;
    if (shape === 'slab') yScale = 0.5;
    else if (shape === 'snowlayer') yScale = 0.22;
    else if (shape === 'plate' || shape === 'carpet') plate = true;
    var W = 14.5;                 // half width of the top rhombus
    var topH = 7;                 // vertical squash of the rhombus
    var sideH = plate ? 3 : 19 * yScale;
    if (plate) {
      var tTop = [cx, 22], tRight = [cx + W, 22 + topH], tBot = [cx, 22 + topH * 2], tLeft = [cx - W, 22 + topH];
      drawParallelogram(ctx, atlasImg, upSrc, tTop, tRight, tLeft, FACE_TINT.top);
      // side aprons
      var sLeft0 = tLeft, sBot = tBot;
      ctx.save();
      ctx.fillStyle = 'rgba(0,0,0,.45)';
      ctx.beginPath();
      ctx.moveTo(sLeft0[0], sLeft0[1]); ctx.lineTo(sBot[0], sBot[1]);
      ctx.lineTo(sBot[0], sBot[1] + sideH); ctx.lineTo(sLeft0[0], sLeft0[1] + sideH);
      ctx.closePath(); ctx.fill();
      ctx.beginPath();
      ctx.moveTo(sBot[0], sBot[1]); ctx.lineTo(tRight[0], tRight[1]);
      ctx.lineTo(tRight[0], tRight[1] + sideH); ctx.lineTo(sBot[0], sBot[1] + sideH);
      ctx.closePath(); ctx.fill();
      ctx.restore();
      return;
    }
    var top = [cx, 5];
    var right = [cx + W, 5 + topH];
    var bot = [cx, 5 + topH * 2];
    var left = [cx - W, 5 + topH];
    var drop = sideH;
    drawParallelogram(ctx, atlasImg, upSrc, top, right, left, FACE_TINT.top);
    drawParallelogram(ctx, atlasImg, leftSrc, left, bot, [left[0], left[1] + drop], FACE_TINT.left);
    drawParallelogram(ctx, atlasImg, rightSrc, bot, right, [bot[0], bot[1] + drop], FACE_TINT.right);
  }

  function selectBlock(id, silent) {
    var b = catalogById[id];
    if (!b) return;
    if (global.Editor) global.Editor.setSelectedBlock(id, defaultStates(b));
    if (!silent) {
      recents = [id].concat(recents.filter(function (x) { return x !== id; })).slice(0, 24);
      saveJSON('ss-recents', recents);
    }
    $$('.block-tile').forEach(function (t) { t.classList.toggle('selected', t.dataset.id === id); });
    renderStatesForm(b);
  }

  function defaultStates(b) {
    var out = {};
    (b.props || []).forEach(function (p) {
      var v = p.values && p.values.length ? p.values[0] : (p.type === 'bool' ? false : 0);
      out[p.name] = v;
    });
    return out;
  }

  function renderStatesForm(b) {
    var box = $('#states-box'), form = $('#states-form');
    form.innerHTML = '';
    if (!b.props || !b.props.length) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    b.props.forEach(function (p) {
      var row = document.createElement('div');
      row.className = 'state-row';
      var label = document.createElement('label');
      label.textContent = p.name;
      label.title = p.name;
      row.appendChild(label);
      var cur = global.Editor ? (global.Editor.selectedStates[p.name]) : p.values[0];
      if (p.type === 'bool') {
        var btn = document.createElement('button');
        btn.className = 'state-toggle' + (cur ? ' on' : '');
        btn.textContent = cur ? 'true' : 'false';
        btn.addEventListener('click', function () {
          var nv = !global.Editor.selectedStates[p.name];
          global.Editor.setState(p.name, nv);
          btn.classList.toggle('on', !!nv);
          btn.textContent = nv ? 'true' : 'false';
        });
        row.appendChild(btn);
      } else {
        var sel = document.createElement('select');
        (p.values || []).forEach(function (v) {
          var o = document.createElement('option');
          o.value = String(v);
          o.textContent = String(v);
          if (String(v) === String(cur)) o.selected = true;
          sel.appendChild(o);
        });
        sel.addEventListener('change', function () {
          var val = sel.value;
          var typed = p.type === 'int' ? parseInt(val, 10) : val;
          global.Editor.setState(p.name, typed);
        });
        row.appendChild(sel);
      }
      form.appendChild(row);
    });
  }

  // ══════════ tools tab ══════════
  function buildToolsTab() {
    var host = $('#tab-tools');
    host.innerHTML =
      '<div class="tool-card"><h3>Fill box</h3><p>Drag between two opposite corners to fill. <b>Hold Shift</b> to fill with air (erase region).</p>' +
        '<div class="tool-option-row"><label>Mode</label><div class="seg" id="seg-fill-mode">' +
          '<button data-m="fill" class="active">Filled</button><button data-m="hollow">Hollow</button><button data-m="walls">Walls</button><button data-m="floor">Floor</button><button data-m="roof">Roof</button>' +
        '</div></div></div>' +
      '<div class="tool-card"><h3>Sphere</h3><p>Drag two corners to span the sphere.</p>' +
        '<div class="tool-option-row"><label>Type</label><div class="seg" id="seg-sphere-mode">' +
          '<button data-m="filled" class="active">Filled</button><button data-m="hollow">Hollow</button>' +
        '</div></div></div>' +
      '<div class="tool-card"><h3>Replace</h3><p>With the Replace tool armed, click any placed block — every block of that type is swapped for the currently selected block (and its states). If a selection is active, only the selection is affected.</p></div>' +
      '<div class="tool-card"><h3>Selection</h3><p>Drag with the Select tool to box-select. Use the toolbar above the viewport:</p>' +
        '<ul class="help-list"><li><b>Fill</b> — set every block in the selection</li>' +
        '<li><b>Move</b> — drag the selection with the Move tool</li>' +
        '<li><b>Rotate / Mirror</b> — 90° steps &amp; axis flips</li>' +
        '<li><b>Duplicate</b> — clone the selection one block above</li>' +
        '<li><b>→ Layer</b> — reassign the selection to the active layer</li></ul></div>' +
      '<div class="tool-card"><h3>Waterlogged</h3><p>Toggle waterlogging on any block via <b>Block states</b> (blocks that support it), or place <b>Water</b> — export writes it as a proper Bedrock secondary layer.</p></div>';
    $('#seg-fill-mode').addEventListener('click', function (e) {
      var b = e.target.closest('button'); if (!b) return;
      $$('#seg-fill-mode button').forEach(function (x) { x.classList.toggle('active', x === b); });
      if (global.Editor) global.Editor.fillMode = b.dataset.m;
    });
    $('#seg-sphere-mode').addEventListener('click', function (e) {
      var b = e.target.closest('button'); if (!b) return;
      $$('#seg-sphere-mode button').forEach(function (x) { x.classList.toggle('active', x === b); });
      if (global.Editor) global.Editor.sphereFilled = (b.dataset.m === 'filled');
    });
  }

  // ══════════ layers tab ══════════
  function renderLayers() {
    var list = $('#layers-list');
    list.innerHTML = '';
    var layers = Store.layers;
    var counts = {};
    Store.cells.forEach(function (c) { counts[c.layer] = (counts[c.layer] || 0) + 1; });
    layers.forEach(function (l) {
      var row = document.createElement('div');
      row.className = 'layer-row' + (l.id === Store.activeLayerId ? ' active' : '');
      row.innerHTML =
        '<button class="layer-vis' + (l.visible ? '' : ' off') + '" title="Toggle visibility">' + (l.visible ? '👁' : '🚫') + '</button>' +
        '<input class="layer-name" maxlength="40" value="' + escapeHtml(l.name) + '">' +
        '<span class="layer-count">' + (counts[l.id] || 0) + '</span>' +
        '<button class="layer-lock' + (l.locked ? ' on' : '') + '" title="Lock layer (blocks can\'t be edited)">' + (l.locked ? '🔒' : '🔓') + '</button>' +
        '<button class="layer-del" title="Delete layer (blocks move to first layer)">🗑</button>';
      row.querySelector('.layer-vis').addEventListener('click', function () { Store.toggleLayerVisible(l.id); });
      row.querySelector('.layer-lock').addEventListener('click', function () { Store.toggleLayerLocked(l.id); });
      row.querySelector('.layer-del').addEventListener('click', function () {
        if (Store.removeLayer(l.id)) toast('Layer deleted');
        else toast('Keep at least one layer', true);
      });
      row.querySelector('.layer-name').addEventListener('change', function (e) { Store.renameLayer(l.id, e.target.value); });
      row.addEventListener('click', function (e) {
        if (e.target.closest('button') || e.target.closest('input')) return;
        Store.setActiveLayer(l.id);
      });
      list.appendChild(row);
    });
  }
  function escapeHtml(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

  // ══════════ selection bar ══════════
  function showSelectionBar(sel) {
    var bar = $('#selection-bar');
    if (!sel) { bar.classList.add('hidden'); return; }
    bar.classList.remove('hidden');
    var dx = sel.max[0] - sel.min[0] + 1, dy = sel.max[1] - sel.min[1] + 1, dz = sel.max[2] - sel.min[2] + 1;
    $('#selection-info').textContent = dx + '×' + dy + '×' + dz;
  }

  // ══════════ save/load ══════════
  function savesIndex() { return loadJSON('ss-saves', {}); }
  function saveSaves(o) { saveJSON('ss-saves', o); }
  function listSaves() {
    var idx = savesIndex();
    return Object.keys(idx).map(function (name) { return { name: name, updated: idx[name].updated, json: idx[name].json }; })
      .sort(function (a, b) { return b.updated - a.updated; });
  }
  function doSave(name) {
    name = (name || '').trim();
    if (!name) { toast('Give the build a name', true); return; }
    var idx = savesIndex();
    idx[name] = { updated: Date.now(), json: Store.serialize() };
    saveSaves(idx);
    toast('Saved “' + name + '”');
    renderSaveList();
  }
  function doLoad(name) {
    var idx = savesIndex();
    if (!idx[name]) { toast('Save not found', true); return; }
    try { Store.deserialize(idx[name].json); toast('Loaded “' + name + '”'); }
    catch (e) { console.error(e); toast('That save is corrupted', true); }
  }
  function doDeleteSave(name) {
    var idx = savesIndex();
    delete idx[name];
    saveSaves(idx);
    renderSaveList();
  }
  function renderSaveList() {
    var host = $('#save-list');
    host.innerHTML = '';
    var saves = listSaves();
    if (!saves.length) { host.innerHTML = '<p class="hint">Nothing saved yet. Your build also autosaves to this browser every few minutes.</p>'; return; }
    saves.forEach(function (s) {
      var row = document.createElement('div');
      row.className = 'save-row';
      var d = new Date(s.updated);
      row.innerHTML = '<div class="save-name-txt">' + escapeHtml(s.name) + '<br><span class="save-meta">' +
        d.toLocaleDateString() + ' ' + d.toLocaleTimeString().slice(0, 5) + '</span></div>' +
        '<button title="Load">📂</button><button title="Delete">🗑</button>';
      var btns = row.querySelectorAll('button');
      btns[0].addEventListener('click', function () { doLoad(s.name); closeDialogs(); });
      btns[1].addEventListener('click', function () { doDeleteSave(s.name); });
      host.appendChild(row);
    });
  }

  // ══════════ dialogs ══════════
  function openDialog(id) {
    $('#overlay').classList.remove('hidden');
    $$('.dialog').forEach(function (d) { d.classList.toggle('hidden', d.id !== id); });
    if (id === 'dialog-save') renderSaveList();
  }
  function closeDialogs() {
    $('#overlay').classList.add('hidden');
    $$('.dialog').forEach(function (d) { d.classList.add('hidden'); });
  }

  // ══════════ boot ══════════
  buildRail();
  buildToolsTab();

  $('#palette-search').addEventListener('input', function (e) {
    searchText = e.target.value;
    $('#palette-clear').style.visibility = searchText ? 'visible' : 'hidden';
    renderGrid();
  });
  $('#palette-clear').addEventListener('click', function () {
    $('#palette-search').value = ''; searchText = '';
    $('#palette-clear').style.visibility = 'hidden'; renderGrid();
  });
  $('#palette-filters').addEventListener('click', function (e) {
    var b = e.target.closest('.chip'); if (!b) return;
    filterMode = b.dataset.filter;
    $$('#palette-filters .chip').forEach(function (c) { c.classList.toggle('active', c === b); });
    renderGrid();
  });
  $('#btn-random-block').addEventListener('click', function () {
    if (!catalog.length) return;
    selectBlock(catalog[(Math.random() * catalog.length) | 0].id);
  });
  $('#btn-add-layer').addEventListener('click', function () {
    var id = Store.addLayer('Layer ' + (Store.layers.length + 1));
    Store.setActiveLayer(id);
  });
  $('#overlay').addEventListener('click', closeDialogs);
  $$('.dialog [data-close]').forEach(function (b) { b.addEventListener('click', closeDialogs); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeDialogs(); });

  // panel tabs
  $('#panel-tabs').addEventListener('click', function (e) {
    var t = e.target.closest('.tab'); if (!t) return;
    $$('#panel-tabs .tab').forEach(function (x) { x.classList.toggle('active', x === t); });
    $$('.tab-page').forEach(function (p) { p.classList.toggle('active', p.id === 'tab-' + t.dataset.tab); });
  });
  $('#btnPanel').addEventListener('click', function () { $('#panel').classList.toggle('open'); });

  global.UI = {
    toast: toast,
    initPalette: initPalette,
    setActiveTool: setActiveTool,
    renderGrid: renderGrid,
    syncSelectedTile: syncSelectedTile,
    selectBlock: selectBlock,
    renderLayers: renderLayers,
    showSelectionBar: showSelectionBar,
    openDialog: openDialog,
    closeDialogs: closeDialogs,
    doSave: doSave,
    doLoad: doLoad,
    renderSaveList: renderSaveList,
    setStatusBar: function (coords, blocks, size) {
      if (coords !== null && coords !== undefined) $('#hud-coords').textContent = 'x ' + coords[0] + '  y ' + coords[1] + '  z ' + coords[2];
      if (blocks !== null && blocks !== undefined) $('#hud-blocks').textContent = blocks.toLocaleString() + ' blocks';
      if (size) $('#hud-size').textContent = size.x + '×' + size.y + '×' + size.z;
    },
    setStatusMsg: function (msg) { $('#status-msg').textContent = msg || ''; },
    getCatalog: function () { return catalog; }
  };
})(window);
