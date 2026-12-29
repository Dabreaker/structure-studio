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
  function buildHut(cells, cx, cz, floorY, faceToX, faceToZ) {
    var R = 2;
    var dx = faceToX - cx, dz = faceToZ - cz;
    var fx = 0, fz = 0;
    if (Math.abs(dx) >= Math.abs(dz)) { fx = dx >= 0 ? 1 : -1; } else { fz = dz >= 0 ? 1 : -1; }
    var doorX = cx + (fx ? fx * R : 0), doorZ = cz + (fz ? fz * R : 0);
    for (var x = cx - R; x <= cx + R; x++) {
      for (var z = cz - R; z <= cz + R; z++) {
        var edge = (x === cx - R || x === cx + R || z === cz - R || z === cz + R);
        if (!edge) continue;
        var isDoor = (x === doorX && z === doorZ);
        for (var y = floorY; y < floorY + 3; y++) {
          if (isDoor && y < floorY + 2) continue;   // open doorway arch — walk right in
          cells.push({ x: x, y: y, z: z, id: 'minecraft:oak_planks', states: {} });
        }
        cells.push({ x: x, y: floorY + 3, z: z, id: 'minecraft:oak_slab', states: { vertical_half: 'top' } });
      }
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
    generateMountainCells: generateMountainCells
  };
})(typeof window !== 'undefined' ? window : globalThis);
