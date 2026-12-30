/* Structure Studio — deterministic world generation (seeded value-noise fBm).
   Pure module: produces plain cell records; caller applies them in one atomic edit. */
(function (global) {
  'use strict';

  function mulberry32(seed) {
    var a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function hash2(ix, iz, seed) {
    var h = seed >>> 0;
    h = Math.imul(h ^ Math.imul(ix, 374761393), 668265263);
    h = Math.imul(h ^ Math.imul(iz, 1274126177), 2246822519);
    h ^= h >>> 13; h = Math.imul(h, 3266489917); h ^= h >>> 16;
    return (h >>> 0) / 4294967295;
  }
  function valueNoise2(x, z, seed) {
    var ix = Math.floor(x), iz = Math.floor(z);
    var fx = x - ix, fz = z - iz;
    var sx = fx * fx * (3 - 2 * fx), sz = fz * fz * (3 - 2 * fz);
    var a = hash2(ix, iz, seed), b = hash2(ix + 1, iz, seed);
    var c = hash2(ix, iz + 1, seed), d = hash2(ix + 1, iz + 1, seed);
    return a + (b - a) * sx + (c - a) * sz + (a - b - c + d) * sx * sz;
  }
  function fbm2(x, z, seed, octaves) {
    var amp = 1, freq = 1, sum = 0, norm = 0;
    for (var i = 0; i < octaves; i++) {
      sum += amp * valueNoise2(x * freq, z * freq, seed + i * 1013);
      norm += amp; amp *= 0.5; freq *= 2.13;
    }
    return sum / norm;
  }

  var W = 64, H = 48, D = 64;
  var MIN_Y = 0, WATER_Y = 11;

  function surfaceH(x, z, seed) {
    var n = fbm2(x * 0.055, z * 0.055, seed, 4);
    // ridge so rivers cut in
    var ridge = Math.abs(fbm2(x * 0.021 + 137.7, z * 0.021 + 54.3, seed ^ 0x5bd1e995, 2) - 0.5) * 2;
    var h = 8 + Math.floor(n * 15) + Math.floor((1 - ridge) * 3);
    return Math.max(4, Math.min(H - 4, h));
  }

  function cellKey(x, y, z) { return x + ',' + y + ',' + z; }

  // plant a 2-4 block oak with rounded canopy at (tx,tz) on top of column baseY; appends to cells
  function plantOak(cells, tx, tz, baseY, rng, W2, D2) {
    var trunk = 4 + ((rng() * 3) | 0);
    for (var ty = baseY + 1; ty <= baseY + trunk; ty++) {
      cells.push({ x: tx, y: ty, z: tz, id: 'minecraft:oak_log', states: {} });
    }
    var top = baseY + trunk;
    for (var dy = -2; dy <= 0; dy++) {
      var r = dy === 0 ? 1 : 2;
      for (var lx = -r; lx <= r; lx++) {
        for (var lz = -r; lz <= r; lz++) {
          if (Math.abs(lx) === r && Math.abs(lz) === r) continue; // rounded corners
          if (lx === 0 && lz === 0 && dy >= -1) continue;          // no leaf inside trunk column
          var lx2 = tx + lx, lz2 = tz + lz;
          if (lx2 < 0 || lz2 < 0 || lx2 >= W2 || lz2 >= D2) continue;
          cells.push({ x: lx2, y: top + dy, z: lz2, id: 'minecraft:oak_leaves', states: { persistent_bit: true } });
        }
      }
    }
  }

  // sprinkle pumpkins on grass columns (blocky food source — survival cannae live on air)
  function scatterPumpkins(cells, heights, rng, W2, D2, waterY, chance) {
    for (var z = 1; z < D2 - 1; z++) {
      for (var x = 1; x < W2 - 1; x++) {
        var h = heights[z * W2 + x];
        if (h <= waterY + 1) continue;
        if (rng() < (chance || 0.012)) {
          cells.push({ x: x, y: h + 1, z: z, id: 'minecraft:pumpkin', states: {} });
        }
      }
    }
  }

  // small oak plank hut with an open doorway arch; opening faces back toward (faceToX, faceToZ)
  function buildHut(cells, cx, cz, floorY, faceToX, faceToZ, wallMat, furnish) {
    var R = 2;
    var dx = faceToX - cx, dz = faceToZ - cz;
    var fx = 0, fz = 0;
    if (Math.abs(dx) >= Math.abs(dz)) { fx = dx >= 0 ? 1 : -1; } else { fz = dz >= 0 ? 1 : -1; }
    wallMat = wallMat || 'minecraft:oak_planks';
    var doorX = cx + (fx ? fx * R : 0), doorZ = cz + (fz ? fz * R : 0);
    for (var x = cx - R; x <= cx + R; x++) {
      for (var z = cz - R; z <= cz + R; z++) {
        var edge = (x === cx - R || x === cx + R || z === cz - R || z === cz + R);
        if (!edge) continue;
        var isDoor = (x === doorX && z === doorZ);
        for (var y = floorY; y < floorY + 3; y++) {
          if (isDoor && y < floorY + 2) continue;   // open doorway arch — walk right in
          cells.push({ x: x, y: y, z: z, id: wallMat, states: {} });
        }
        cells.push({ x: x, y: floorY + 3, z: z, id: 'minecraft:oak_slab', states: { vertical_half: 'top' } });
      }
    }
    if (furnish === 'straw') {
      // a straw bed tucked in the far corner from the door — the 1.26.50 touch
      var bx = cx - (fx ? fx : 0), bz = cz - (fz ? fz : 0);
      cells.push({ x: bx, y: floorY, z: bz, id: 'minecraft:straw_bed', states: { cardinal_direction: fx ? (fx > 0 ? 'east' : 'west') : (fz > 0 ? 'south' : 'north'), head_piece_bit: false, occupied_bit: false } });
      cells.push({ x: bx + (fx ? fx : 1), y: floorY, z: bz + (fz ? fz : 0), id: 'minecraft:straw_bed', states: { cardinal_direction: fx ? (fx > 0 ? 'east' : 'west') : (fz > 0 ? 'south' : 'north'), head_piece_bit: true, occupied_bit: false } });
    }
  }

  function generateGardenCells() {
    var out = generateFlatCells();
    var cells = out.cells;
    var rng = mulberry32(0x6A6F39);
    var heights = new Int16Array(W * D);
    for (var i = 0; i < W * D; i++) heights[i] = 4;
    // trees — same rejection sampling as terrain
    var trunks = [];
    for (var tries = 0; tries < 240; tries++) {
      var tx = 2 + ((rng() * (W - 4)) | 0);
      var tz = 2 + ((rng() * (D - 4)) | 0);
      if (Math.abs(tx - W / 2) < 6 && Math.abs(tz - D / 2) < 6) continue; // keep spawn clear
      var clear = true;
      for (var j = 0; j < trunks.length; j++) {
        var ddx = trunks[j][0] - tx, ddz = trunks[j][1] - tz;
        if (ddx * ddx + ddz * ddz < 25) { clear = false; break; }
      }
      if (!clear) continue;
      trunks.push([tx, tz]);
      plantOak(cells, tx, tz, 4, rng, W, D);
    }
    // flowers + tall grass
    var flora = ['minecraft:tallgrass', 'minecraft:poppy', 'minecraft:dandelion', 'minecraft:fern', 'minecraft:oxeye_daisy', 'minecraft:cornflower'];
    for (var z = 1; z < D - 1; z++) {
      for (var x = 1; x < W - 1; x++) {
        if (rng() < 0.06) cells.push({ x: x, y: 5, z: z, id: flora[(rng() * flora.length) | 0], states: {} });
      }
    }
    scatterPumpkins(cells, heights, rng, W, D, -1, 0.016);
    // starter hut just west of spawn
    buildHut(cells, W / 2 - 5, D / 2, 5, W / 2, D / 2);
    return { cells: cells, size: { x: W, y: H, z: D }, waterY: -1, spawn: { x: W / 2, y: 5, z: D / 2 } };
  }

  function generateDesertCells(seed) {
    seed = (seed >>> 0) || 1;
    var rng = mulberry32(seed ^ 0xC0FFEE);
    var cells = [];
    var heights = new Int16Array(W * D);
    for (var z = 0; z < D; z++) {
      for (var x = 0; x < W; x++) {
        var n = fbm2(x * 0.06, z * 0.06, seed, 3);
        var dune = Math.abs(fbm2(x * 0.023 + 71.3, z * 0.023 + 19.9, seed ^ 0x77aa, 2) - 0.5) * 2;
        var h = 4 + Math.floor(n * 4) + Math.floor(dune * 3);   // low mesas
        h = Math.max(3, Math.min(12, h));
        heights[z * W + x] = h;
        for (var y = 0; y <= h; y++) {
          var id;
          if (y === 0) id = 'minecraft:bedrock';
          else if (y === h) id = 'minecraft:sand';
          else id = 'minecraft:sandstone';
          cells.push({ x: x, y: y, z: z, id: id, states: {} });
        }
      }
    }
    // cacti + dead bushes — no trees in the desert
    for (var t = 0; t < 90; t++) {
      var cx = 2 + ((rng() * (W - 4)) | 0), cz = 2 + ((rng() * (D - 4)) | 0);
      var ch = heights[cz * W + cx];
      if (Math.abs(cx - W / 2) < 4 && Math.abs(cz - D / 2) < 4) continue;
      var tall = 1 + ((rng() * 3) | 0);
      for (var cy = ch + 1; cy <= ch + tall; cy++) {
        cells.push({ x: cx, y: cy, z: cz, id: 'minecraft:cactus', states: {} });
      }
    }
    for (var b = 0; b < 60; b++) {
      var bx = 1 + ((rng() * (W - 2)) | 0), bz = 1 + ((rng() * (D - 2)) | 0);
      var bh = heights[bz * W + bx];
      cells.push({ x: bx, y: bh + 1, z: bz, id: 'minecraft:deadbush', states: {} });
    }
    scatterPumpkins(cells, heights, rng, W, D, -1, 0.004);
    buildHut(cells, W / 2 + 5, D / 2, heights[(D / 2) * W + (W / 2 + 5)] + 1, W / 2, D / 2);
    return { cells: cells, size: { x: W, y: H, z: D }, waterY: -1, spawn: spawnAtDesert(seed, heights) };
  }

  function generateMountainCells(seed) {
    seed = (seed >>> 0) || 1;
    var rng = mulberry32(seed ^ 0x51AB);
    var cells = [];
    var heights = new Int16Array(W * D);
    var MT_WATER = 12;
    for (var z = 0; z < D; z++) {
      for (var x = 0; x < W; x++) {
        var n = fbm2(x * 0.045, z * 0.045, seed, 4);
        // ridge noise sharpens peaks
        var ridge = 1 - Math.abs(fbm2(x * 0.032 + 13.7, z * 0.032 + 41.1, seed ^ 0x3f39, 3) - 0.5) * 2;
        var h = 7 + Math.floor(n * 14) + Math.floor(ridge * ridge * 17);
        h = Math.max(5, Math.min(H - 6, h));
        heights[z * W + x] = h;
        var snowy = h >= 26;
        var rocky = h >= 19;
        for (var y = 0; y <= h; y++) {
          var id;
          if (y === 0) id = 'minecraft:bedrock';
          else if (y === h) id = snowy ? 'minecraft:snow' : (h <= MT_WATER + 1 ? 'minecraft:sand' : 'minecraft:grass');
          else if (y >= h - 3) id = rocky ? 'minecraft:stone' : (h <= MT_WATER + 1 ? 'minecraft:sand' : 'minecraft:dirt');
          else id = 'minecraft:stone';
          cells.push({ x: x, y: y, z: z, id: id, states: {} });
        }
        if (h < MT_WATER) {
          for (var wy = h + 1; wy <= MT_WATER; wy++) {
            cells.push({ x: x, y: wy, z: z, id: 'minecraft:water', states: { liquid_depth: 0 } });
          }
        }
      }
    }
    // sparse oaks on the green slopes
    var trunks = [];
    for (var t = 0; t < 120; t++) {
      var tx = 2 + ((rng() * (W - 4)) | 0), tz = 2 + ((rng() * (D - 4)) | 0);
      var th = heights[tz * W + tx];
      if (th <= MT_WATER + 1 || th >= 19) continue;
      var clear = true;
      for (var j = 0; j < trunks.length; j++) {
        var ddx = trunks[j][0] - tx, ddz = trunks[j][1] - tz;
        if (ddx * ddx + ddz * ddz < 25) { clear = false; break; }
      }
      if (!clear) continue;
      trunks.push([tx, tz]);
      plantOak(cells, tx, tz, th, rng, W, D);
    }
    scatterPumpkins(cells, heights, rng, W, D, MT_WATER, 0.006);
    return { cells: cells, size: { x: W, y: H, z: D }, waterY: MT_WATER, spawn: spawnAtHeights(heights, MT_WATER) };
  }

  function spawnAtDesert(seed, heights) {
    return spawnAtHeights(heights, -1);
  }

  function spawnAtHeights(heights, waterY) {
    var cx = W / 2 | 0, cz = D / 2 | 0;
    for (var r = 0; r < 22; r++) {
      for (var dz = -r; dz <= r; dz++) {
        for (var dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
          var x = cx + dx, z = cz + dz;
          if (x < 2 || z < 2 || x >= W - 2 || z >= D - 2) continue;
          var h = heights[z * W + x];
          if (h > waterY + 1) return { x: x + 0.5, y: h + 1, z: z + 0.5 };
        }
      }
    }
    return { x: cx + 0.5, y: heights[cz * W + cx] + 1, z: cz + 0.5 };
  }

  // ── 1.26.50 Wilderness Bound — Dappled Forest: poplar wood, autumn canopy, leaf litter ──
  function plantPoplar(cells, tx, tz, baseY, rng, W2, D2, litterSpots) {
    var trunk = 4 + ((rng() * 3) | 0);
    for (var ty = baseY + 1; ty <= baseY + trunk; ty++) {
      cells.push({ x: tx, y: ty, z: tz, id: 'minecraft:poplar_log', states: { pillar_axis: 'y' } });
    }
    var top = baseY + trunk;
    var palette = ['minecraft:yellow_poplar_leaves', 'minecraft:orange_poplar_leaves', 'minecraft:orange_poplar_leaves', 'minecraft:yellow_poplar_leaves', 'minecraft:red_poplar_leaves'];
    for (var dy = -2; dy <= 0; dy++) {
      var r = dy === 0 ? 1 : 2;
      for (var lx = -r; lx <= r; lx++) {
        for (var lz = -r; lz <= r; lz++) {
          if (Math.abs(lx) === r && Math.abs(lz) === r) continue;
          if (lx === 0 && lz === 0 && dy >= -1) continue;
          var lx2 = tx + lx, lz2 = tz + lz;
          if (lx2 < 0 || lz2 < 0 || lx2 >= W2 || lz2 >= D2) continue;
          cells.push({ x: lx2, y: top + dy, z: lz2, id: palette[(rng() * palette.length) | 0], states: { persistent_bit: true } });
        }
      }
    }
    // shelf mushrooms bracketed onto the trunk — Dappled Forest's signature fungus
    var tiers = 1 + ((rng() * 2) | 0);
    var dirs = [[1, 0, 'east'], [-1, 0, 'west'], [0, 1, 'south'], [0, -1, 'north']];
    for (var i = 0; i < tiers; i++) {
      var pick = dirs[(rng() * 4) | 0];
      var mx = tx + pick[0], mz = tz + pick[1];
      if (mx < 0 || mz < 0 || mx >= W2 || mz >= D2) continue;
      cells.push({ x: mx, y: baseY + 1 + ((rng() * trunk) | 0), z: mz, id: 'minecraft:shelf_mushroom',
                   states: { cardinal_direction: pick[2], growth: 2 + ((rng() * 6) | 0) } });
    }
    // a ring of leaf litter under the canopy
    if (litterSpots) {
      for (var li = 0; li < 6; li++) {
        var ang = rng() * Math.PI * 2, rad = 1.2 + rng() * 1.6;
        var lx3 = Math.round(tx + Math.cos(ang) * rad), lz3 = Math.round(tz + Math.sin(ang) * rad);
        if (lx3 < 0 || lz3 < 0 || lx3 >= W2 || lz3 >= D2) continue;
        litterSpots.push([lx3, lz3]);
      }
    }
  }

  function generateDappledForestCells(seed) {
    seed = (seed >>> 0) || 1;
    var rng = mulberry32(seed ^ 0xD4CC1ED);
    var cells = [];
    for (var z = 0; z < D; z++) {
      for (var x = 0; x < W; x++) {
        cells.push({ x: x, y: 0, z: z, id: 'minecraft:bedrock', states: {} });
        for (var y = 1; y <= 4; y++) cells.push({ x: x, y: y, z: z, id: 'minecraft:dirt', states: {} });
        cells.push({ x: x, y: 5, z: z, id: 'minecraft:grass', states: {} });
      }
    }
    var trunks = [];
    var litter = [];
    for (var tries = 0; tries < 210; tries++) {
      var tx = 2 + ((rng() * (W - 4)) | 0);
      var tz = 2 + ((rng() * (D - 4)) | 0);
      if (Math.abs(tx - W / 2) < 6 && Math.abs(tz - D / 2) < 6) continue; // spawn clear
      var clear = true;
      for (var j = 0; j < trunks.length; j++) {
        var ddx = trunks[j][0] - tx, ddz = trunks[j][1] - tz;
        if (ddx * ddx + ddz * ddz < 22) { clear = false; break; }
      }
      if (!clear) continue;
      trunks.push([tx, tz]);
      plantPoplar(cells, tx, tz, 5, rng, W, D, litter);
    }
    // carpets of red autumn litter on the grass
    var litterSeen = {};
    for (var li = 0; li < litter.length; li++) {
      var lx = litter[li][0], lz = litter[li][1], lk = lx + ',' + lz;
      if (litterSeen[lk]) continue;
      litterSeen[lk] = 1;
      cells.push({ x: lx, y: 6, z: lz, id: 'minecraft:leaf_litter',
                   states: { cardinal_direction: ['south', 'west', 'north', 'east'][(rng() * 4) | 0], growth: (rng() * 8) | 0 } });
    }
    for (var s = 0; s < 110; s++) {  // red shrubs
      var sx = 1 + ((rng() * (W - 2)) | 0), sz = 1 + ((rng() * (D - 2)) | 0);
      if (Math.abs(sx - W / 2) < 3 && Math.abs(sz - D / 2) < 3) continue;
      cells.push({ x: sx, y: 6, z: sz, id: 'minecraft:red_shrub', states: {} });
    }
    for (var f = 0; f < 80; f++) {   // wildflower meadows
      var fx = 1 + ((rng() * (W - 2)) | 0), fz = 1 + ((rng() * (D - 2)) | 0);
      cells.push({ x: fx, y: 6, z: fz, id: 'minecraft:wildflowers',
                   states: { cardinal_direction: ['south', 'west', 'north', 'east'][(rng() * 4) | 0], growth: (rng() * 8) | 0 } });
    }
    for (var g = 0; g < 40; g++) {   // young poplars scattered between the veterans
      var gx = 1 + ((rng() * (W - 2)) | 0), gz = 1 + ((rng() * (D - 2)) | 0);
      cells.push({ x: gx, y: 6, z: gz, id: 'minecraft:poplar_sapling', states: { age_bit: rng() < 0.35 } });
    }
    scatterPumpkins(cells, (function () { var hgt = new Int16Array(W * D); for (var i = 0; i < W * D; i++) hgt[i] = 5; return hgt; })(), rng, W, D, -1, 0.010);
    buildHut(cells, W / 2 - 5, D / 2, 6, W / 2, D / 2, 'minecraft:poplar_planks', 'straw');
    return { cells: cells, size: { x: W, y: H, z: D }, waterY: -1, spawn: { x: W / 2, y: 6, z: D / 2 } };
  }

  // ── 1.26.70 Deep Freeze — Ice Caves: enclosed frozen cavern, frosted floor, igloo ceiling ──
  function generateIceCavesCells(seed) {
    seed = (seed >>> 0) || 1;
    var rng = mulberry32(seed ^ 0x1CECA7E);
    var cells = [];
    var floorH = new Int16Array(W * D);
    var roofY = new Int16Array(W * D);
    var cx = W / 2 | 0, cz = D / 2 | 0;
    for (var z = 0; z < D; z++) {
      for (var x = 0; x < W; x++) {
        var n = fbm2(x * 0.075, z * 0.075, seed, 3);
        var h = 4 + Math.floor(n * 4);
        floorH[z * W + x] = h;
        var rn = fbm2(x * 0.06 + 211.4, z * 0.06 + 87.1, seed ^ 0xB17, 3);
        roofY[z * W + x] = 27 + Math.floor(rn * 6);   // roof underside varies 27..32
      }
    }
    for (var z2 = 0; z2 < D; z2++) {
      for (var x2 = 0; x2 < W; x2++) {
        var hh = floorH[z2 * W + x2], ry = roofY[z2 * W + x2];
        for (var y = 0; y <= hh; y++) {
          var id;
          if (y === 0) id = 'minecraft:bedrock';
          else if (y === hh) id = (hh <= 4 || rng() < 0.16) ? 'minecraft:blue_ice' : 'minecraft:snow';
          else if (y === hh - 1) id = 'minecraft:packed_ice';
          else id = 'minecraft:stone';
          cells.push({ x: x2, y: y, z: z2, id: id, states: {} });
        }
        // 4 solid layers are indistinguishable from a mile of rock from inside the cave —
        // filling to H would 2x the cell count for invisible geometry
        for (var ry2 = ry; ry2 < ry + 4; ry2++) {
          var id2;
          if (ry2 === ry) id2 = (rng() < 0.22) ? 'minecraft:packed_ice' : ((rng() < 0.12) ? 'minecraft:calcite' : 'minecraft:stone');
          else id2 = 'minecraft:stone';
          cells.push({ x: x2, y: ry2, z: z2, id: id2, states: {} });
        }
      }
    }
    // calcite & packed-ice brick formations rising from the floor
    for (var f = 0; f < 26; f++) {
      var fx2 = 2 + ((rng() * (W - 4)) | 0), fz2 = 2 + ((rng() * (D - 4)) | 0);
      var fh = floorH[fz2 * W + fx2];
      if (Math.abs(fx2 - cx) < 5 && Math.abs(fz2 - cz) < 5) continue;
      var kind = rng();
      if (kind < 0.4) {
        var pil = 1 + ((rng() * 3) | 0);   // calcite pillar
        for (var p = 1; p <= pil; p++) cells.push({ x: fx2, y: fh + p, z: fz2, id: 'minecraft:calcite_pillar', states: { pillar_axis: 'y' } });
      } else if (kind < 0.7) {
        cells.push({ x: fx2, y: fh + 1, z: fz2, id: 'minecraft:chiseled_packed_ice', states: {} });
      } else {
        cells.push({ x: fx2, y: fh + 1, z: fz2, id: 'minecraft:snow_bricks', states: {} });
      }
    }
    // brittle ice patches on the frozen floor — handle with care
    for (var b = 0; b < 46; b++) {
      var bx = 1 + ((rng() * (W - 2)) | 0), bz = 1 + ((rng() * (D - 2)) | 0);
      if (Math.abs(bx - cx) < 4 && Math.abs(bz - cz) < 4) continue;
      var bh = floorH[bz * W + bx];
      cells.push({ x: bx, y: bh + 1, z: bz, id: 'minecraft:brittle_ice', states: { age: 0 } });
    }
    // hanging igloos from the cave roof + stalagmites from the floor
    var hangThick = ['tip', 'tip', 'frustum', 'middle', 'middle', 'base'];
    for (var i2 = 0; i2 < 110; i2++) {
      var ix = 1 + ((rng() * (W - 2)) | 0), iz = 1 + ((rng() * (D - 2)) | 0);
      if (Math.abs(ix - cx) < 4 && Math.abs(iz - cz) < 4) continue;
      var ry3 = roofY[iz * W + ix];
      cells.push({ x: ix, y: ry3 - 1, z: iz, id: 'minecraft:icicle',
                   states: { hanging: true, attached_bit: true, dripstone_thickness: hangThick[(rng() * hangThick.length) | 0] } });
    }
    for (var i3 = 0; i3 < 80; i3++) {
      var jx = 1 + ((rng() * (W - 2)) | 0), jz = 1 + ((rng() * (D - 2)) | 0);
      if (Math.abs(jx - cx) < 4 && Math.abs(jz - cz) < 4) continue;
      var jh = floorH[jz * W + jx];
      cells.push({ x: jx, y: jh + 1, z: jz, id: 'minecraft:pointed_dripstone',
                   states: { hanging: false, dripstone_thickness: ['tip', 'frustum', 'middle', 'base'][(rng() * 4) | 0] } });
    }
    // ice crystals — the Deep Freeze light sources (floors & roof undersides)
    for (var i4 = 0; i4 < 46; i4++) {
      var kx = 1 + ((rng() * (W - 2)) | 0), kz = 1 + ((rng() * (D - 2)) | 0);
      if (Math.abs(kx - cx) < 3 && Math.abs(kz - cz) < 3) continue;
      var kh = floorH[kz * W + kx];
      cells.push({ x: kx, y: kh + 1, z: kz, id: 'minecraft:ice_crystal', states: { block_face: 'up' } });
    }
    for (var i5 = 0; i5 < 26; i5++) {
      var lx2 = 1 + ((rng() * (W - 2)) | 0), lz2 = 1 + ((rng() * (D - 2)) | 0);
      var ry4 = roofY[lz2 * W + lx2];
      cells.push({ x: lx2, y: ry4 - 1, z: lz2, id: 'minecraft:ice_crystal', states: { block_face: 'down' } });
    }
    return { cells: cells, size: { x: W, y: H, z: D }, waterY: -1, spawn: { x: cx + 0.5, y: floorH[cz * W + cx] + 1, z: cz + 0.5 } };
  }

  function generateTerrainCells(seed) {
    seed = (seed >>> 0) || 1;
    var rng = mulberry32(seed ^ 0x9E3779B9);
    var cells = [];
    var heights = new Int16Array(W * D);

    for (var z = 0; z < D; z++) {
      for (var x = 0; x < W; x++) {
        var h = surfaceH(x, z, seed);
        heights[z * W + x] = h;
        var beach = h <= WATER_Y + 1;
        for (var y = 0; y <= h; y++) {
          var id;
          if (y === 0) id = 'minecraft:bedrock';
          else if (y === h) id = beach ? 'minecraft:sand' : 'minecraft:grass';
          else if (y >= h - 3) id = beach ? 'minecraft:sand' : 'minecraft:dirt';
          else id = 'minecraft:stone';
          cells.push({ x: x, y: y, z: z, id: id, states: {} });
        }
        if (h < WATER_Y) {
          for (var wy = h + 1; wy <= WATER_Y; wy++) {
            cells.push({ x: x, y: wy, z: z, id: 'minecraft:water', states: { liquid_depth: 0 } });
          }
        }
      }
    }

    // trees — poisson-ish rejection against previous trunks
    var trunks = [];
    for (var tries = 0; tries < 340; tries++) {
      var tx = 2 + ((rng() * (W - 4)) | 0);
      var tz = 2 + ((rng() * (D - 4)) | 0);
      var th = heights[tz * W + tx];
      if (th <= WATER_Y + 1 || th >= H - 8) continue;
      var clear = true;
      for (var i = 0; i < trunks.length; i++) {
        var dx = trunks[i][0] - tx, dz = trunks[i][1] - tz;
        if (dx * dx + dz * dz < 25) { clear = false; break; }
      }
      if (!clear) continue;
      trunks.push([tx, tz]);
      plantOak(cells, tx, tz, th, rng, W, D);
    }
    scatterPumpkins(cells, heights, rng, W, D, WATER_Y, 0.012);

    // flowers + short grass sprinkled on grass
    var flora = ['minecraft:tallgrass', 'minecraft:poppy', 'minecraft:dandelion', 'minecraft:fern', 'minecraft:oxeye_daisy', 'minecraft:cornflower'];
    for (var fz = 1; fz < D - 1; fz++) {
      for (var fx = 1; fx < W - 1; fx++) {
        var fh = heights[fz * W + fx];
        if (fh <= WATER_Y + 1) continue;
        if (rng() < 0.055) {
          var id = flora[(rng() * flora.length) | 0];
          cells.push({ x: fx, y: fh + 1, z: fz, id: id, states: {} });
        }
      }
    }

    var spawn = spawnAtHeights(heights, WATER_Y);
    buildHut(cells, Math.round(spawn.x) + 5, Math.round(spawn.z), surfaceH(Math.round(spawn.x) + 5, Math.round(spawn.z), seed) + 1, spawn.x, spawn.z);
    return { cells: cells, size: { x: W, y: H, z: D }, waterY: WATER_Y, spawn: spawn };
  }

  function generateFlatCells() {
    var cells = [];
    for (var z = 0; z < D; z++) {
      for (var x = 0; x < W; x++) {
        cells.push({ x: x, y: 0, z: z, id: 'minecraft:bedrock', states: {} });
        for (var y = 1; y <= 3; y++) cells.push({ x: x, y: y, z: z, id: 'minecraft:dirt', states: {} });
        cells.push({ x: x, y: 4, z: z, id: 'minecraft:grass', states: {} });
      }
    }
    return { cells: cells, size: { x: W, y: H, z: D }, waterY: -1, spawn: { x: W / 2, y: 5, z: D / 2 } };
  }

  function spawnAt(seed) {
    var cx = W / 2 | 0, cz = D / 2 | 0;
    return { x: cx + 0.5, y: surfaceH(cx, cz, seed) + 1, z: cz + 0.5 };
  }

  global.WorldGen = {
    WORLD_W: W, WORLD_H: H, WORLD_D: D,
    surfaceH: surfaceH,
    generateTerrainCells: generateTerrainCells,
    generateFlatCells: generateFlatCells,
    generateGardenCells: generateGardenCells,
    generateDesertCells: generateDesertCells,
    generateMountainCells: generateMountainCells,
    generateDappledForestCells: generateDappledForestCells,
    generateIceCavesCells: generateIceCavesCells
  };
})(typeof window !== 'undefined' ? window : globalThis);
