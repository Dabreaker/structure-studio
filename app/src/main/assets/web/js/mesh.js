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

  // ── exact vanilla-proportioned geometry helpers ──
  // Bedrock weirdo_direction: 0=E, 1=W, 2=S, 3=N (direction the low edge faces)
  var DIRV = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  function leftOf(f) { return [f[1], -f[0]]; }   // CCW from above (facing E → left is N)
  function rightOf(f) { return [-f[1], f[0]]; }  // CW from above
  // half of the footprint on side f (f must be axis aligned), y0..y1 — uvHalf: [start,end] cell-v fraction for sides
  function halfBox(f, y0, y1, uvHalf) {
    var r = (f[0] === 1) ? [0.5, y0, 0, 1, y1, 1]
          : (f[0] === -1) ? [0, y0, 0, 0.5, y1, 1]
          : (f[1] === 1) ? [0, y0, 0.5, 1, y1, 1]
          : [0, y0, 0, 1, y1, 0.5];
    var b = box(r[0], r[1], r[2], r[3], r[4], r[5]);
    if (uvHalf) b.uvSide = uvHalf;
    return b;
  }
  function quarterBoxAt(fHigh, fTurn, y0, y1, uvHalf) {
    var x0 = (fHigh[0] === -1) ? 0 : (fHigh[0] === 1 ? 0.5 : (fTurn[0] === 1 ? 0.5 : 0));
    var x1 = (fHigh[0] === -1) ? 0.5 : (fHigh[0] === 1 ? 1 : (fTurn[0] === 1 ? 1 : 0.5));
    var z0 = (fHigh[1] === -1) ? 0 : (fHigh[1] === 1 ? 0.5 : (fTurn[1] === 1 ? 0.5 : 0));
    var z1 = (fHigh[1] === -1) ? 0.5 : (fHigh[1] === 1 ? 1 : (fTurn[1] === 1 ? 1 : 0.5));
    var b = box(x0, y0, z0, x1, y1, z1);
    if (uvHalf) b.uvSide = uvHalf;
    return b;
  }
  var BOTTOM_HALF = [0.5, 1], TOP_HALF = [0, 0.5];

  function makeBracket(cardinal, wide, y0, y1, reach) {
    var half = wide / 2, o = 0.5 - half;
    var d = String(cardinal || 'south');
    if (d === 'north') return box(o, y0, 0, 1 - o, y1, reach);
    if (d === 'east') return box(1 - reach, y0, o, 1, y1, 1 - o);
    if (d === 'west') return box(0, y0, o, reach, y1, 1 - o);
    return box(o, y0, 1 - reach, 1 - o, y1, 1); // south
  }

  function boxesFor(cell, info, neighbors) {
    var shape = info.shape || 'cube';
    var s = cell.states || {};
    switch (shape) {
      case 'cube': return [box(0, 0, 0, 1, 1, 1)];
      case 'slab': {
        return (String(s.vertical_half) === 'top')
          ? [{ kind: 'box', b: [0, 0.5, 0, 1, 1, 1], uvSide: TOP_HALF }]
          : [{ kind: 'box', b: [0, 0, 0, 1, 0.5, 1], uvSide: BOTTOM_HALF }];
      }
      case 'plate': return [box(0, 0, 0, 1, 0.0625, 1)];
      case 'carpet': return [box(0, 0, 0, 1, 0.0625, 1)];
      case 'snowlayer': return [box(0, 0, 0, 1, 0.125, 1)];
      case 'stairs': {
        var up = !!s.upside_down_bit;
        var dir = Number(s.weirdo_direction);
        if (!isFinite(dir)) dir = 0;
        dir &= 3;
        var corner = String(s.corner || 'none');
        var f = DIRV[dir];
        var high = [-f[0], -f[1]];               // high side faces opposite the low edge
        var turn = (corner === 'inner_left' || corner === 'outer_left') ? leftOf(f)
                 : (corner === 'inner_right' || corner === 'outer_right') ? rightOf(f) : null;
        // full-height slab on the non-stepped side
        var slabY = up ? [0.5, 1] : [0, 0.5];
        var halfY = up ? [0, 0.5] : [0.5, 1];
        var halfUV = up ? BOTTOM_HALF : TOP_HALF;
        var out = [box(0, slabY[0], 0, 1, slabY[1], 1)];
        out[0].uvSide = up ? TOP_HALF : BOTTOM_HALF;
        if (corner === 'none' || !turn) {
          out.push(halfBox(high, halfY[0], halfY[1], halfUV));
          return out;
        }
        if (corner.indexOf('inner') === 0) {
          // L-shape: high half + turn-side half
          out.push(halfBox(high, halfY[0], halfY[1], halfUV));
          out.push(halfBox(turn, halfY[0], halfY[1], halfUV));
          return out;
        }
        // outer corner: only the corner quarter rises
        out.push(quarterBoxAt(high, turn, halfY[0], halfY[1], halfUV));
        return out;
      }
      case 'door': {
        // Bedrock: panel spans the full cell width, flush with the back edge (opposite cardinal_direction).
        // Open: rotated 90° around the hinge, flush with the hinge-side edge.
        var cf = String(s.cardinal_direction || 'south');
        var dirV = { east: [1, 0], west: [-1, 0], south: [0, 1], north: [0, -1] }[cf] || [0, 1];
        var thickness = 0.1875;
        var open = !!s.open_bit;
        var hingeLeft = !!s.door_hinge_bit; // bedrock: hinge on the right side when facing the door (viewed from front)
        // viewed from the front (looking at the door), left hand side = CCW of facing
        var hinge = hingeLeft ? leftOf(dirV) : rightOf(dirV);
        var back = [-dirV[0], -dirV[1]];
        if (!open) {
          // flush with the back edge, along the width axis
          if (dirV[0] !== 0) {
            var bx0 = dirV[0] === 1 ? 0 : 1 - thickness;
            return [box(bx0, 0, 0, bx0 + thickness, 1, 1)];
          }
          var bz0 = dirV[1] === 1 ? 0 : 1 - thickness;
          return [box(0, 0, bz0, 1, 1, bz0 + thickness)];
        }
        // open: perpendicular to the wall, hinged at the hinge-side corner
        if (hinge[0] !== 0) {
          var hx0 = hinge[0] === 1 ? 1 - thickness : 0;
          return [box(hx0, 0, 0, hx0 + thickness, 1, 1)];
        }
        var hz0 = hinge[1] === 1 ? 1 - thickness : 0;
        return [box(0, 0, hz0, 1, 1, hz0 + thickness)];
      }
      case 'trapdoor': {
        if (s.open_bit) {
          var d = Number(s.direction) || 0; // 0/1 = hinge on z edge, 2/3 = hinge on x edge
          if (d === 0) return [box(0, 0, 0.8125, 1, 1, 1)];
          if (d === 1) return [box(0, 0, 0, 1, 1, 0.1875)];
          if (d === 2) return [box(0.8125, 0, 0, 1, 1, 1)];
          return [box(0, 0, 0, 0.1875, 1, 1)];
        }
        return s.upside_down_bit ? [{ kind: 'box', b: [0, 0.8125, 0, 1, 1, 1], uvSide: TOP_HALF }]
                                  : [{ kind: 'box', b: [0, 0, 0, 1, 0.1875, 1], uvSide: BOTTOM_HALF }];
      }
      case 'fence_gate': {
        // Bedrock: two posts + two horizontal bars; closed leaf spans the gate width.
        // Open: leaf swings 90° (runs along the gate's facing axis, flush to one post side).
        var c2 = String(s.cardinal_direction || s.direction_facing || 'south');
        var alongX = (c2 === 'east' || c2 === 'west');
        var openGate = !!s.open_bit;
        if (!openGate) {
          if (alongX) {
            return [box(0.4125, 0, 0, 0.5875, 1, 0.125), box(0.4125, 0, 0.875, 0.5875, 1, 1),
                    box(0.4375, 0.3125, 0, 0.5625, 0.5, 1), box(0.4375, 0.625, 0, 0.5625, 0.8125, 1)];
          }
          return [box(0, 0, 0.4125, 0.125, 1, 0.5875), box(0.875, 0, 0.4125, 1, 1, 0.5875),
                  box(0, 0.3125, 0.4375, 1, 0.5, 0.5625), box(0, 0.625, 0.4375, 1, 0.8125, 0.5625)];
        }
        // open leaf: posts stay put (fixed fixtures); only the planks rotate to run along the facing axis
        if (alongX) {
          return [box(0.4125, 0, 0, 0.5875, 1, 0.125), box(0.4125, 0, 0.875, 0.5875, 1, 1),
                  box(0, 0.3125, 0.4375, 1, 0.5, 0.5625), box(0, 0.625, 0.4375, 1, 0.8125, 0.5625)];
        }
        return [box(0, 0, 0.4125, 0.125, 1, 0.5875), box(0.875, 0, 0.4125, 1, 1, 0.5875),
                box(0.4375, 0.3125, 0, 0.5625, 0.5, 1), box(0.4375, 0.625, 0, 0.5625, 0.8125, 1)];
      }
      case 'fence': {
        var boxes = [box(0.25, 0, 0.25, 0.75, 1, 0.75)];
        var arms = [[1, 0, 'east'], [-1, 0, 'west'], [0, 1, 'south'], [0, -1, 'north']];
        for (var i = 0; i < 4; i++) {
          var dx = arms[i][0], dz = arms[i][1], side = arms[i][2];
          var stKey = 'connection_' + side;
          var want = (s[stKey] === undefined) ? connectsFence(neighbors[dx + ',' + dz]) : !!s[stKey];
          if (!want) continue;
          // vanilla arms: y 6–9/16 and 12–15/16
          if (dx === 1) boxes.push(box(0.5, 0.375, 0.375, 1, 0.5625, 0.625), box(0.5, 0.75, 0.375, 1, 0.9375, 0.625));
          else if (dx === -1) boxes.push(box(0, 0.375, 0.375, 0.5, 0.5625, 0.625), box(0, 0.75, 0.375, 0.5, 0.9375, 0.625));
          else if (dz === 1) boxes.push(box(0.375, 0.375, 0.5, 0.625, 0.5625, 1), box(0.375, 0.75, 0.5, 0.625, 0.9375, 1));
          else boxes.push(box(0.375, 0.375, 0, 0.625, 0.5625, 0.5), box(0.375, 0.75, 0, 0.625, 0.9375, 0.5));
        }
        return boxes;
      }
      case 'wall': {
        // Bedrock 1.26 wall: connection states (none/short/tall) per side + wall_post_bit.
        // Fallback: derive from neighbors + always-post for legacy structures.
        var stPost = s.wall_post_bit;
        var post = (stPost === undefined) ? true : !!stPost;
        var boxes2 = [];
        if (post) boxes2.push(box(0.1875, 0, 0.1875, 0.8125, 0.9375, 0.8125));
        var sides = [[1, 0, 'east'], [-1, 0, 'west'], [0, 1, 'south'], [0, -1, 'north']];
        var SHORT = [0.3125, 0.75], TALL = [0.3125, 0.9375];
        for (var j = 0; j < 4; j++) {
          var dx2 = sides[j][0], dz2 = sides[j][1], side2 = sides[j][2];
          var stKey2 = 'wall_connection_type_' + side2;
          var conn = s[stKey2];
          if (conn === undefined) {
            var nb = neighbors[dx2 + ',' + dz2];
            conn = connectsFence(nb) ? 'tall' : 'none';
          }
          if (conn === 'none') continue;
          var y = (conn === 'tall') ? TALL : SHORT;
          if (dx2 === 1) boxes2.push(box(0.5, y[0], 0.25, 1, y[1], 0.75));
          else if (dx2 === -1) boxes2.push(box(0, y[0], 0.25, 0.5, y[1], 0.75));
          else if (dz2 === 1) boxes2.push(box(0.25, y[0], 0.5, 0.75, y[1], 1));
          else boxes2.push(box(0.25, y[0], 0, 0.75, y[1], 0.5));
        }
        if (!boxes2.length) boxes2.push(box(0.1875, 0, 0.1875, 0.8125, 0.9375, 0.8125)); // orphaned armless wall: keep a post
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
      case 'speleothem': {
        // pointed_dripstone / icicle — centered tapering column by dripstone_thickness
        var t3 = String(s.dripstone_thickness || 'middle');
        var w = { base: 0.625, middle: 0.5, frustum: 0.375, tip: 0.25, merge: 0.1875 }[t3] || 0.5;
        var o = (1 - w) / 2;
        return [box(o, 0, o, 1 - o, 1, 1 - o)];
      }
      case 'cluster': {
        // amethyst buds/cluster & ice crystal — stepped pyramid anchored to block_face
        var stem = String(cell.id || '').replace(/^minecraft:/, '');
        var sz = 0.625;
        if (stem === 'small_amethyst_bud') sz = 0.25;
        else if (stem === 'medium_amethyst_bud') sz = 0.4;
        else if (stem === 'large_amethyst_bud') sz = 0.5;
        else if (stem === 'amethyst_cluster' || stem === 'ice_crystal') sz = 0.62;
        var face = String(s.block_face || 'up');
        // three stacked tiers of decreasing width, anchored at the attach face
        var t1 = sz, t2 = sz * 0.66, t3w = sz * 0.36;
        var h1 = 0.4, h2 = 0.32, h3 = 0.28;
        var l1 = 0, l2 = h1, l3 = h1 + h2;
        var boxes4 = [];
        function tier(w_, y0, y1) {
          var off = (1 - w_) / 2;
          return [off, y0, off, 1 - off, y1, 1 - off];
        }
        // build along the anchor axis. We build along +Y then rotate the box coords manually.
        function ybox(wb, y0, y1) { var o2 = (1 - wb) / 2; boxes4.push(box(o2, y0, o2, 1 - o2, y1, 1 - o2)); }
        if (face === 'up') { ybox(t1, l1, l1 + h1); ybox(t2, l2, l2 + h2); ybox(t3w, l3, l3 + h3); }
        else if (face === 'down') {
          boxes4.push(box((1 - t1) / 2, 1 - h1, (1 - t1) / 2, 1 - (1 - t1) / 2, 1, 1 - (1 - t1) / 2));
          boxes4.push(box((1 - t2) / 2, 1 - h1 - h2, (1 - t2) / 2, 1 - (1 - t2) / 2, 1 - h1, 1 - (1 - t2) / 2));
          boxes4.push(box((1 - t3w) / 2, 1 - h1 - h2 - h3, (1 - t3w) / 2, 1 - (1 - t3w) / 2, 1 - h1 - h2, 1 - (1 - t3w) / 2));
        } else {
          // side faces: horizontal pyramid along the face normal
          var axis = { east: [1, 0], west: [-1, 0], south: [0, 1], north: [0, -1] }[face] || [0, 1];
          var wid = 1 - t1, len = h1;
          var levels = [[t1, 0, h1], [t2, h1, h1 + h2], [t3w, h1 + h2, h1 + h2 + h3]];
          for (var li = 0; li < levels.length; li++) {
            var wl = levels[li][0], a = levels[li][1], b = levels[li][2];
            var offL = (1 - wl) / 2;
            if (axis[0] === 1) boxes4.push(box(a, offL, offL, b, 1 - offL, 1 - offL));
            else if (axis[0] === -1) boxes4.push(box(1 - b, offL, offL, 1 - a, 1 - offL, 1 - offL));
            else if (axis[1] === 1) boxes4.push(box(offL, offL, a, 1 - offL, 1 - offL, b));
            else boxes4.push(box(offL, offL, 1 - b, 1 - offL, 1 - offL, 1 - a));
          }
        }
        // two side spikes for silhouette
        var soff = 0.18, ss = sz * 0.34;
        return boxes4;
      }
      case 'shelf': {
        // shelf mushrooms — a bracket "shelf" of fungi sticking out of the cardinal-facing plane.
        // growth 0-7 scales bracket width/protrusion; upper tiers unlock at higher growth.
        var g = +(s.growth);
        if (!isFinite(g)) g = 0;
        g = Math.max(0, Math.min(7, Math.floor(g)));
        var wide = 0.30 + g * 0.08;          // bracket width (0.30 .. 0.86)
        var reach = 0.18 + g * 0.055;        // how far it sticks out (0.18 .. 0.57)
        var out = [makeBracket(s.cardinal_direction, wide, 0.30, 0.46, reach)];
        if (g >= 4) out.push(makeBracket(s.cardinal_direction, wide * 0.62, 0.47, 0.60, reach * 0.72));
        return out;
      }
      case 'bed':
        return [{ kind: 'box', b: [0, 0, 0, 1, 0.5625, 1], uvSide: TOP_HALF }];
      case 'cake': {
        var out5 = [box(0.0625, 0, 0.0625, 0.9375, 0.4375, 0.9375)];
        var stem5 = String(cell.id || '').replace(/^minecraft:/, '');
        if (stem5.indexOf('candle_cake') !== -1) out5.push(box(0.4375, 0.4375, 0.4375, 0.5625, 0.6875, 0.5625));
        return out5;
      }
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
    function faceCell(info, face, override) {
      if (override !== undefined && override !== null) return override;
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
      if (i.shape === 'speleothem' || i.shape === 'cluster') return 'empty';
      if (/leaf_litter|straw_bed/.test(c.id || '')) return 'empty';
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

    // brittle_ice cracks up as age rises (vanilla ages 0-15 across 4 crack textures)
    function crackOverrideFor(cell, info) {
      var cc = info.crack_cells;
      if (!cc || !cc.length) return null;
      var age = +(cell.states && cell.states.age);
      if (!isFinite(age)) return null;
      var idx = Math.min(3, Math.max(0, Math.floor(age / 5)));
      return cc[idx];
    }

    var opaque = newAcc(), cutout = newAcc(), translucent = newAcc();

    cells.forEach(function (cell, k) {
      if (hiddenLayers[cell.layer]) return;
      var pos = global.Store.parseKey(k);
      var x = pos[0], y = pos[1], z = pos[2];
      var info = atlas.blocks[cell.id];
      var crackOverride = null;
      if (info) crackOverride = crackOverrideFor(cell, info);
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
      var needCutout = info.render === 'cutout' || info.shape === 'speleothem' || info.shape === 'cluster' || info.shape === 'shelf' ||
                       /leaf_litter|straw_bed/.test(cell.id || '');
      var acc = info.render === 'translucent' ? translucent : (needCutout ? cutout : opaque);
      var parts = boxesFor(cell, info, neighborsOf(x, y, z));

      for (var i = 0; i < parts.length; i++) {
        var part = parts[i];
        if (part.kind === 'plane') {
          var t = uvOfCell(faceCell(info, FACE.NORTH, crackOverride));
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
        var uvSide = part.uvSide || null; // [vStart, vEnd] cell-v fraction (0 = cell top) for the 4 side faces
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
          var t2 = uvOfCell(faceCell(info, qd.f, crackOverride));
          var isSide = (qd.f !== FACE.UP && qd.f !== FACE.DOWN);
          var uvs = qd.uvs.map(function (u) {
            var vv = u[1];
            if (uvSide && isSide) vv = uvSide[0] + (uvSide[1] - uvSide[0]) * u[1];
            return [t2[0] + u[0] * t2[2], t2[1] + vv * t2[3]];
          });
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
