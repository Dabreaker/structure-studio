/* Structure Studio — voxel mesher: boxes per shape, hidden-face culling, per-vertex AO.
   Emits three merged BufferGeometries: opaque, cutout (alphaTest), translucent (water). */
(function (global) {
  'use strict';

  var FACE = { UP: 0, DOWN: 1, NORTH: 2, SOUTH: 3, EAST: 4, WEST: 5 };
  var FACE_KEY = ['up', 'down', 'north', 'south', 'east', 'west'];
  var FACE_LIGHT = [1.0, 0.5, 0.8, 0.8, 0.6, 0.6];
  var AO_LEVELS = [0.42, 0.58, 0.76, 1.0];

  function box(x0, y0, z0, x1, y1, z1) { return { kind: 'box', b: [x0, y0, z0, x1, y1, z1] }; }
  function plane(cx, cz, y0, y1, angleDeg) { return { kind: 'plane', cx: cx, cz: cz, y0: y0, y1: y1, angle: angleDeg }; }

  function boxesFor(cell, info, neighbors) {
    var shape = info.shape || 'cube';
    var s = cell.states || {};
    switch (shape) {
      case 'cube': return [box(0, 0, 0, 1, 1, 1)];
      case 'slab':
        return (String(s.vertical_half) === 'top') ? [box(0, 0.5, 0, 1, 1, 1)] : [box(0, 0, 0, 1, 0.5, 1)];
      case 'plate': return [box(0, 0, 0, 1, 0.0625, 1)];
      case 'carpet': return [box(0, 0, 0, 1, 0.0625, 1)];
      case 'snowlayer': return [box(0, 0, 0, 1, 0.125, 1)];
      case 'stairs': {
        var up = !!s.upside_down_bit;
        var dir = Number(s.weirdo_direction) || 0; // 0 E, 1 W, 2 S, 3 N
        if (up) {
          var top = box(0, 0.5, 0, 1, 1, 1);
          var low;
          if (dir === 0) low = box(0, 0, 0, 0.5, 0.5, 1);
          else if (dir === 1) low = box(0.5, 0, 0, 1, 0.5, 1);
          else if (dir === 2) low = box(0, 0, 0, 1, 0.5, 0.5);
          else low = box(0, 0, 0.5, 1, 0.5, 1);
          return [top, low];
        }
        var base = box(0, 0, 0, 1, 0.5, 1);
        var hi;
        if (dir === 0) hi = box(0, 0.5, 0, 0.5, 1, 1);
        else if (dir === 1) hi = box(0.5, 0.5, 0, 1, 1, 1);
        else if (dir === 2) hi = box(0, 0.5, 0, 1, 1, 0.5);
        else hi = box(0, 0.5, 0.5, 1, 1, 1);
        return [base, hi];
      }
      case 'door': {
        var c = String(s.cardinal_direction || 'south');
        var alongX = (c === 'east' || c === 'west');
        return alongX ? [box(0.4125, 0, 0, 0.5875, 1, 1)] : [box(0, 0, 0.4125, 1, 1, 0.5875)];
      }
      case 'trapdoor': {
        if (s.open_bit) {
          // open trapdoor = full-height thin vertical panel, hinged at the facing edge
          var d = Number(s.direction) || 0; // 0/1 along X hinge on z, 2/3 along Z hinge on x
          if (d === 0) return [box(0, 0, 0.8125, 1, 1, 1)];
          if (d === 1) return [box(0, 0, 0, 1, 1, 0.1875)];
          if (d === 2) return [box(0.8125, 0, 0, 1, 1, 1)];
          return [box(0, 0, 0, 0.1875, 1, 1)];
        }
        return s.upside_down_bit ? [box(0, 0.8125, 0, 1, 1, 1)] : [box(0, 0, 0, 1, 0.1875, 1)];
      }
      case 'fence_gate': {
        var c2 = String(s.cardinal_direction || s.direction_facing || 'south');
        var alongX2 = (c2 === 'east' || c2 === 'west');
        if (alongX2) {
          return [box(0.4125, 0, 0, 0.5875, 1, 0.125), box(0.4125, 0, 0.875, 0.5875, 1, 1),
                  box(0.4375, 0.3125, 0, 0.5625, 0.5, 1), box(0.4375, 0.625, 0, 0.5625, 0.8125, 1)];
        }
        return [box(0, 0, 0.4125, 0.125, 1, 0.5875), box(0.875, 0, 0.4125, 1, 1, 0.5875),
                box(0, 0.3125, 0.4375, 1, 0.5, 0.5625), box(0, 0.625, 0.4375, 1, 0.8125, 0.5625)];
      }
      case 'fence': {
        var boxes = [box(0.3125, 0, 0.3125, 0.6875, 1, 0.6875)];
        var arms = [[1, 0], [-1, 0], [0, 1], [0, -1]];
        for (var i = 0; i < 4; i++) {
          var dx = arms[i][0], dz = arms[i][1];
          if (!connectsFence(neighbors[dx + ',' + dz])) continue;
          if (dx === 1) boxes.push(box(0.5, 0.375, 0.375, 1, 0.625, 0.625), box(0.5, 0.625, 0.375, 1, 0.875, 0.625));
          else if (dx === -1) boxes.push(box(0, 0.375, 0.375, 0.5, 0.625, 0.625), box(0, 0.625, 0.375, 0.5, 0.875, 0.625));
          else if (dz === 1) boxes.push(box(0.375, 0.375, 0.5, 0.625, 0.625, 1), box(0.375, 0.625, 0.5, 0.625, 0.875, 1));
          else boxes.push(box(0.375, 0.375, 0, 0.625, 0.625, 0.5), box(0.375, 0.625, 0, 0.625, 0.875, 0.5));
        }
        return boxes;
      }
      case 'wall': {
        var arms2 = [[1, 0], [-1, 0], [0, 1], [0, -1]];
        var boxes2 = [box(0.1875, 0, 0.1875, 0.8125, 0.9375, 0.8125)];
        for (var j = 0; j < 4; j++) {
          var dx2 = arms2[j][0], dz2 = arms2[j][1];
          if (!connectsFence(neighbors[dx2 + ',' + dz2])) continue;
          if (dx2 === 1) boxes2.push(box(0.5, 0.3125, 0.25, 1, 0.8125, 0.75));
          else if (dx2 === -1) boxes2.push(box(0, 0.3125, 0.25, 0.5, 0.8125, 0.75));
          else if (dz2 === 1) boxes2.push(box(0.25, 0.3125, 0.5, 0.75, 0.8125, 1));
          else boxes2.push(box(0.25, 0.3125, 0, 0.75, 0.8125, 0.5));
        }
        return boxes2;
      }
      case 'pane': {
        var arms3 = [[1, 0], [-1, 0], [0, 1], [0, -1]];
        var boxes3 = [box(0.4375, 0, 0.4375, 0.5625, 1, 0.5625)];
        for (var k = 0; k < 4; k++) {
          var dx3 = arms3[k][0], dz3 = arms3[k][1];
          if (!connectsPane(neighbors[dx3 + ',' + dz3])) continue;
          if (dx3 === 1) boxes3.push(box(0.5, 0, 0.4375, 1, 1, 0.5625));
          else if (dx3 === -1) boxes3.push(box(0, 0, 0.4375, 0.5, 1, 0.5625));
          else if (dz3 === 1) boxes3.push(box(0.4375, 0, 0.5, 0.5625, 1, 1));
          else boxes3.push(box(0.4375, 0, 0, 0.5625, 1, 0.5));
        }
        return boxes3;
      }
      case 'cross':
        return [plane(0.5, 0.5, 0, 0.8125, 45), plane(0.5, 0.5, 0, 0.8125, 135)];
      default:
        return [box(0, 0, 0, 1, 1, 1)];
    }
  }

  function connectsFence(n) {
    if (!n) return false;
    if (n.render === 'invisible' || n.render === 'translucent' || n.render === 'cutout') return false;
    return n.shape === 'fence' || n.shape === 'wall' || n.shape === 'fence_gate' ||
           /_fence$|_wall$|_fence_gate$/.test(n.rawId || '');
  }
  function connectsPane(n) {
    if (!n) return false;
    if (n.render === 'invisible') return false;
    return !/water|ice/.test(n.rawId || '');
  }

  function newAcc() { return { pos: [], uv: [], col: [], idx: [], vcount: 0 }; }

  function pushQuad(acc, p, uv, shade) {
    var base = acc.vcount;
    for (var i = 0; i < 4; i++) {
      acc.pos.push(p[i][0], p[i][1], p[i][2]);
      acc.uv.push(uv[i][0], uv[i][1]);
      acc.col.push(shade[i], shade[i], shade[i]);
    }
    acc.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    acc.vcount += 4;
  }

  function aoCorner(getOcc, fx, fy, fz, d1x, d1y, d1z, d2x, d2y, d2z) {
    var s1 = getOcc(fx + d1x, fy + d1y, fz + d1z) === 'full' ? 1 : 0;
    var s2 = getOcc(fx + d2x, fy + d2y, fz + d2z) === 'full' ? 1 : 0;
    var c  = getOcc(fx + d1x + d2x, fy + d1y + d2y, fz + d1z + d2z) === 'full' ? 1 : 0;
    var level = (s1 && s2) ? 0 : 3 - (s1 + s2 + c);
    return AO_LEVELS[level];
  }

  // brightness per corner, same corner order as the quad arrays below
  function faceShade(getOcc, aoEnabled, face, x, y, z) {
    var light = FACE_LIGHT[face];
    if (!aoEnabled) return [light, light, light, light];
    var ao;
    if (face === FACE.UP) {
      var fy = y + 1;
      // quad order: (-x,+z) (+x,+z) (+x,-z) (-x,-z)
      ao = [aoCorner(getOcc, x, fy, z, -1, 0, 0, 0, 0, 1),
            aoCorner(getOcc, x, fy, z, 1, 0, 0, 0, 0, 1),
            aoCorner(getOcc, x, fy, z, 1, 0, 0, 0, 0, -1),
            aoCorner(getOcc, x, fy, z, -1, 0, 0, 0, 0, -1)];
    } else if (face === FACE.DOWN) {
      var fy2 = y - 1;
      // quad order: (-x,-z) (+x,-z) (+x,+z) (-x,+z)
      ao = [aoCorner(getOcc, x, fy2, z, -1, 0, 0, 0, 0, -1),
            aoCorner(getOcc, x, fy2, z, 1, 0, 0, 0, 0, -1),
            aoCorner(getOcc, x, fy2, z, 1, 0, 0, 0, 0, 1),
            aoCorner(getOcc, x, fy2, z, -1, 0, 0, 0, 0, 1)];
    } else if (face === FACE.NORTH) {
      // quad order: (-,bottom) (-,top) (+,top) (+,bottom)
      ao = [aoCorner(getOcc, x, y, z - 1, -1, 0, 0, 0, -1, 0),
            aoCorner(getOcc, x, y, z - 1, -1, 0, 0, 0, 1, 0),
            aoCorner(getOcc, x, y, z - 1, 1, 0, 0, 0, 1, 0),
            aoCorner(getOcc, x, y, z - 1, 1, 0, 0, 0, -1, 0)];
    } else if (face === FACE.SOUTH) {
      ao = [aoCorner(getOcc, x, y, z + 1, 1, 0, 0, 0, -1, 0),
            aoCorner(getOcc, x, y, z + 1, 1, 0, 0, 0, 1, 0),
            aoCorner(getOcc, x, y, z + 1, -1, 0, 0, 0, 1, 0),
            aoCorner(getOcc, x, y, z + 1, -1, 0, 0, 0, -1, 0)];
    } else if (face === FACE.EAST) {
      // quad order: (-z,bottom) (-z,top) (+z,top) (+z,bottom)
      ao = [aoCorner(getOcc, x + 1, y, z, 0, 0, -1, 0, -1, 0),
            aoCorner(getOcc, x + 1, y, z, 0, 0, -1, 0, 1, 0),
            aoCorner(getOcc, x + 1, y, z, 0, 0, 1, 0, 1, 0),
            aoCorner(getOcc, x + 1, y, z, 0, 0, 1, 0, -1, 0)];
    } else { // WEST quad: (+z,bottom) (+z,top) (-z,top) (-z,bottom)
      ao = [aoCorner(getOcc, x - 1, y, z, 0, 0, 1, 0, -1, 0),
            aoCorner(getOcc, x - 1, y, z, 0, 0, 1, 0, 1, 0),
            aoCorner(getOcc, x - 1, y, z, 0, 0, -1, 0, 1, 0),
            aoCorner(getOcc, x - 1, y, z, 0, 0, -1, 0, -1, 0)];
    }
    return ao.map(function (v) { return v * light; });
  }

  function build(cells, size, atlas, opts) {
    opts = opts || {};
    var aoEnabled = opts.ao !== false;
    var hiddenLayers = opts.hiddenLayers || {};

    var uvCache = {};
    function uvOfCell(cellIdx) {
      if (uvCache[cellIdx] === undefined) {
        var col = cellIdx % atlas.cols, row = (cellIdx / atlas.cols) | 0;
        var u0 = (col * atlas.cell + atlas.pad) / atlas.width;
        var v0 = (row * atlas.cell + atlas.pad) / atlas.height;
        uvCache[cellIdx] = [u0, v0, atlas.tile / atlas.width, atlas.tile / atlas.height];
      }
      return uvCache[cellIdx];
    }
    function faceCell(info, face) {
      var c = info.faces[FACE_KEY[face]];
      if (c === undefined || c === null) c = info.faces.north || info.faces.up || 0;
      return c;
    }
    function occAt(x, y, z) {
      var c = global.Store.getCell(x, y, z);
      if (!c) return 'empty';
      if (hiddenLayers[c.layer]) return 'empty';
      var i = atlas.blocks[c.id];
      if (!i) return 'full';
      if (i.render === 'invisible' || i.render === 'translucent' || i.render === 'cutout') return 'empty';
      return 'full';
    }
    function neighborsOf(x, y, z) {
      var n = {};
      var dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
      for (var i = 0; i < 4; i++) {
        var dx = dirs[i][0], dz = dirs[i][1];
        var c = global.Store.getCell(x + dx, y, z + dz);
        if (c && hiddenLayers[c.layer]) c = null;
        var info = c ? atlas.blocks[c.id] : null;
        n[dx + ',' + dz] = c ? { render: info ? info.render : 'cube', shape: info ? info.shape : 'cube', rawId: c.id.replace(/^minecraft:/, '') } : null;
      }
      return n;
    }

    var opaque = newAcc(), cutout = newAcc(), translucent = newAcc();

    cells.forEach(function (cell, k) {
      if (hiddenLayers[cell.layer]) return;
      var pos = global.Store.parseKey(k);
      var x = pos[0], y = pos[1], z = pos[2];
      var info = atlas.blocks[cell.id];
      if (!info) {
        var stem = cell.id.replace(/^minecraft:/, '');
        var guess = 'cube';
        if (/(^|_)stairs$/.test(stem)) guess = 'stairs';
        else if (/(^|_)slab$/.test(stem)) guess = 'slab';
        else if (/(^|_)trapdoor$/.test(stem)) guess = 'trapdoor';
        else if (/(^|_)door$/.test(stem)) guess = 'door';
        else if (/(^|_)fence$/.test(stem)) guess = 'fence';
        else if (/(^|_)fence_gate$/.test(stem)) guess = 'fence_gate';
        else if (/(^|_)wall$/.test(stem)) guess = 'wall';
        else if (/(^|_)pane$/.test(stem)) guess = 'pane';
        else if (/(^|_)carpet$/.test(stem)) guess = 'carpet';
        else if (/(^|_)pressure_plate$/.test(stem)) guess = 'plate';
        info = { faces: { up: 0, down: 0, north: 0, south: 0, east: 0, west: 0 }, shape: guess, ao: 1, render: 'cube' };
      }
      if (info.render === 'invisible') return;
      var acc = info.render === 'translucent' ? translucent : (info.render === 'cutout' ? cutout : opaque);
      var parts = boxesFor(cell, info, neighborsOf(x, y, z));

      for (var i = 0; i < parts.length; i++) {
        var part = parts[i];
        if (part.kind === 'plane') {
          var t = uvOfCell(faceCell(info, FACE.NORTH));
          var y0 = y + part.y0, y1 = y + part.y1;
          var half = 0.42, ang = part.angle * Math.PI / 180;
          var ddx = Math.cos(ang) * half, ddz = Math.sin(ang) * half;
          var corners = [
            [x + part.cx - ddx, y0, z + part.cz - ddz],
            [x + part.cx + ddx, y0, z + part.cz + ddz],
            [x + part.cx + ddx, y1, z + part.cz + ddz],
            [x + part.cx - ddx, y1, z + part.cz - ddz]
          ];
          var uvs = [[0, 1], [1, 1], [1, 0], [0, 0]].map(function (u) { return [t[0] + u[0] * t[2], t[1] + u[1] * t[3]]; });
          pushQuad(acc, corners, uvs, [1, 1, 1, 1]);
          continue;
        }
        var b = part.b, i2;
        var x0 = x + b[0], y0b = y + b[1], z0 = z + b[2];
        var x1 = x + b[3], y1b = y + b[4], z1 = z + b[5];
        var isFullCube = (b[0] === 0 && b[1] === 0 && b[2] === 0 && b[3] === 1 && b[4] === 1 && b[5] === 1);
        var quads = [
          { f: FACE.UP, corners: [[x0, y1b, z1], [x1, y1b, z1], [x1, y1b, z0], [x0, y1b, z0]], uvs: [[0, 0], [1, 0], [1, 1], [0, 1]], n: [0, 1, 0] },
          { f: FACE.DOWN, corners: [[x0, y0b, z0], [x1, y0b, z0], [x1, y0b, z1], [x0, y0b, z1]], uvs: [[0, 0], [1, 0], [1, 1], [0, 1]], n: [0, -1, 0] },
          { f: FACE.NORTH, corners: [[x0, y0b, z0], [x0, y1b, z0], [x1, y1b, z0], [x1, y0b, z0]], uvs: [[0, 1], [0, 0], [1, 0], [1, 1]], n: [0, 0, -1] },
          { f: FACE.SOUTH, corners: [[x1, y0b, z1], [x1, y1b, z1], [x0, y1b, z1], [x0, y0b, z1]], uvs: [[0, 1], [0, 0], [1, 0], [1, 1]], n: [0, 0, 1] },
          { f: FACE.EAST, corners: [[x1, y0b, z0], [x1, y1b, z0], [x1, y1b, z1], [x1, y0b, z1]], uvs: [[0, 1], [0, 0], [1, 0], [1, 1]], n: [1, 0, 0] },
          { f: FACE.WEST, corners: [[x0, y0b, z1], [x0, y1b, z1], [x0, y1b, z0], [x0, y0b, z0]], uvs: [[0, 1], [0, 0], [1, 0], [1, 1]], n: [-1, 0, 0] }
        ];
        for (var q = 0; q < quads.length; q++) {
          var qd = quads[q];
          if (isFullCube) {
            var nInfo = null;
            var nc = global.Store.getCell(x + qd.n[0], y + qd.n[1], z + qd.n[2]);
            if (nc && !hiddenLayers[nc.layer]) {
              nInfo = atlas.blocks[nc.id];
              if (!nInfo) nInfo = { render: 'cube' };
            }
            if (nInfo) {
              if (nInfo.render === 'cube' || nInfo.render === 'opaque') continue;               // fully opaque neighbor
              if (nInfo.render === 'translucent' && info.render === 'translucent' && nc.id === cell.id) continue; // water-water
            }
          }
          var shade = faceShade(occAt, aoEnabled && info.ao !== 0, qd.f, x, y, z);
          var t2 = uvOfCell(faceCell(info, qd.f));
          var uvs = qd.uvs.map(function (u) { return [t2[0] + u[0] * t2[2], t2[1] + u[1] * t2[3]]; });
          pushQuad(acc, qd.corners, uvs, shade);
        }
      }
    });

    return { opaque: finishAcc(opaque), cutout: finishAcc(cutout), translucent: finishAcc(translucent) };
  }

  function finishAcc(acc) {
    if (!acc.vcount) return null;
    var g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(acc.pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(acc.uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(acc.col, 3));
    g.setIndex(acc.idx);
    g.computeBoundingSphere();
    return g;
  }

  global.MeshBuilder = { build: build, FACE_LIGHT: FACE_LIGHT };
})(typeof window !== 'undefined' ? window : globalThis);
