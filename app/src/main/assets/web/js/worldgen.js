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
      var trunk = 4 + ((rng() * 3) | 0);
      for (var ty = th + 1; ty <= th + trunk; ty++) {
        cells.push({ x: tx, y: ty, z: tz, id: 'minecraft:oak_log', states: {} });
      }
      var top = th + trunk;
      for (var dy = -2; dy <= 0; dy++) {
        var r = dy === 0 ? 1 : 2;
        for (var lx = -r; lx <= r; lx++) {
          for (var lz = -r; lz <= r; lz++) {
            if (Math.abs(lx) === r && Math.abs(lz) === r) continue; // rounded corners
            if (lx === 0 && lz === 0 && dy >= -1) continue;          // no leaf inside trunk column
            var lx2 = tx + lx, lz2 = tz + lz;
            if (lx2 < 0 || lz2 < 0 || lx2 >= W || lz2 >= D) continue;
            cells.push({ x: lx2, y: top + dy, z: lz2, id: 'minecraft:oak_leaves', states: { persistent_bit: true } });
          }
        }
      }
    }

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

    return { cells: cells, size: { x: W, y: H, z: D }, waterY: WATER_Y, spawn: spawnAt(seed) };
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
    generateFlatCells: generateFlatCells
  };
})(typeof window !== 'undefined' ? window : globalThis);
