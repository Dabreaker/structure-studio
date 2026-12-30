/* Structure Studio — Play mode: creative walkabout inside the voxel world.
   First-person controller (touch joystick + look-drag, keyboard + pointer-lock),
   raycast block place/break, chunked meshing, day/night cycle, weather, particles.
   The play world IS the editor document — export it as .mcstructure any time. */
(function (global) {
  'use strict';

  var CHUNK = 16;
  var EYE = 1.62, PLAYER_H = 1.8, PLAYER_HALF = 0.3;
  var WALK = 4.6, SPRINT = 6.1, FLY = 11.5;
  var GRAVITY = 26, JUMP_VEL = 9.4;
  var REACH = 6.2;
  var CYCLE_SECONDS = 600; // full day in 10 minutes

  var active = false;
  var worldName = null, worldSeed = 1, worldKind = 'structure';
  var dayTime = 0.32, dayCount = 1, cycleSpeed = 1, rainOn = false;

  var scene = null, renderer = null, canvasEl = null;
  var playCamera = null;
  var chunkMeshes = {};    // chunkKey -> { opaque, cutout, translucent }
  var sharedMats = null;
  var sky = null, stars = null, sunSprite = null, moonSprite = null;
  var cloudGroup = null, sunLight = null, hemiLight = null, rainPoints = null;
  var particles = [];

  var player = { x: 32.5, y: 30, z: 32.5, vx: 0, vy: 0, vz: 0, yaw: Math.PI * 0.75, pitch: -0.08, onGround: false, flying: false, inWater: false, sprint: false };
  var keys = {};
  var breakHeld = false, breakTimer = 0;
  var selectedSlot = 0;
  var joyActive = false, joyId = -1, joyOrigin = { x: 0, y: 0 }, joyVec = { x: 0, y: 0 };
  var lookId = -1, lookLast = { x: 0, y: 0 };
  var jumpRequested = 0, flyTapTimes = [];
  var jumpHeld = false;
  var lastFrame = 0;
  var hotbarPoll = 0;
  var anchorCell = null, anchorHelper = null;
  var pickedBlockId = null;

  // ───────────────────────── chunk meshing (bucket then build) ─────────────────────────
  function chunkKeyOf(cx, cy, cz) { return cx + ',' + cy + ',' + cz; }

  function disposeChunk(k) {
    var entry = chunkMeshes[k];
    if (!entry) return;
    ['opaque', 'cutout', 'translucent'].forEach(function (kind) {
      var m = entry[kind];
      if (m) { scene.remove(m); m.geometry.dispose(); }
    });
    delete chunkMeshes[k];
  }

  function disposeAllChunks() {
    for (var k in chunkMeshes) if (Object.prototype.hasOwnProperty.call(chunkMeshes, k)) disposeChunk(k);
  }

  function bucketCells() {
    var buckets = {};
    Store.cells.forEach(function (cell, k) {
      var p = Store.parseKey(k);
      var cx = Math.floor(p[0] / CHUNK), cy = Math.floor(p[1] / CHUNK), cz = Math.floor(p[2] / CHUNK);
      var ck = chunkKeyOf(cx, cy, cz);
      var bucket = buckets[ck];
      if (!bucket) bucket = buckets[ck] = new Map();
      bucket.set(k, cell);
    });
    return buckets;
  }

  function getSharedMats() {
    if (sharedMats) return sharedMats;
    var BR = global.__editor || {};
    var tex = BR.atlasTexture || null;
    sharedMats = {
      opaque: new THREE.MeshLambertMaterial({ vertexColors: true, map: tex }),
      cutout: new THREE.MeshLambertMaterial({ vertexColors: true, map: tex, alphaTest: 0.4, side: THREE.DoubleSide }),
      translucent: new THREE.MeshLambertMaterial({ vertexColors: true, map: tex, transparent: true, opacity: 0.72, depthWrite: false, side: THREE.DoubleSide })
    };
    var b = BR.getBrightness ? BR.getBrightness() : 1;
    for (var k in sharedMats) sharedMats[k].color.setScalar(b);
    return sharedMats;
  }


  function withNormals(parts) {
    ['opaque', 'cutout', 'translucent'].forEach(function (kind) {
      if (parts[kind] && parts[kind].computeVertexNormals) parts[kind].computeVertexNormals();
    });
    return parts;
  }

  function rebuildAllChunks() {
    var ed = global.__editor;
    if (!ed) return;
    if (!scene) { scene = ed.scene; renderer = ed.renderer; canvasEl = ed.canvas; }
    disposeAllChunks();
    var buckets = bucketCells();
    var hidden = {};
    Store.layers.forEach(function (l) { if (!l.visible) hidden[l.id] = true; });
    var mats = getSharedMats();
    var aoOn = ed.getAO ? ed.getAO() : true;
    for (var ck in buckets) {
      if (!Object.prototype.hasOwnProperty.call(buckets, ck)) continue;
      var parts = withNormals(MeshBuilder.build(buckets[ck], Store.size, ed.atlasMeta, { ao: aoOn, hiddenLayers: hidden }));
      ['opaque', 'cutout', 'translucent'].forEach(function (kind) {
        var geo = parts[kind];
        if (!geo) return;
        var mesh = new THREE.Mesh(geo, mats[kind]);
        mesh.matrixAutoUpdate = false;
        scene.add(mesh);
        if (!chunkMeshes[ck]) chunkMeshes[ck] = {};
        chunkMeshes[ck][kind] = mesh;
      });
    }
  }

  // Rebuild only the chunks touched by the given cell keys (plus 3x3x3 neighbours —
  // face culling and per-vertex AO read across chunk borders). Falls back to a full
  // rebuild when called with no keys.
  function rebuildSomeChunks(keysList) {
    if (!scene) { var ed = global.__editor; if (ed) { scene = ed.scene; renderer = ed.renderer; canvasEl = ed.canvas; } }
    var wanted = {};
    keysList.forEach(function (key) {
      var p = Store.parseKey(key);
      var cx = Math.floor(p[0] / CHUNK), cy = Math.floor(p[1] / CHUNK), cz = Math.floor(p[2] / CHUNK);
      for (var dx = -1; dx <= 1; dx++) for (var dy = -1; dy <= 1; dy++) for (var dz = -1; dz <= 1; dz++) {
        wanted[chunkKeyOf(cx + dx, cy + dy, cz + dz)] = true;
      }
    });
    var buckets = {};
    Store.cells.forEach(function (cell, k) {
      var p = Store.parseKey(k);
      var ck = chunkKeyOf(Math.floor(p[0] / CHUNK), Math.floor(p[1] / CHUNK), Math.floor(p[2] / CHUNK));
      if (wanted[ck]) {
        var b = buckets[ck];
        if (!b) b = buckets[ck] = new Map();
        b.set(k, cell);
      }
    });
    var ed2 = global.__editor || {};
    var hidden = {};
    Store.layers.forEach(function (l) { if (!l.visible) hidden[l.id] = true; });
    var mats = getSharedMats();
    var aoOn = ed2.getAO ? ed2.getAO() : true;
    for (var ck in wanted) {
      if (!Object.prototype.hasOwnProperty.call(wanted, ck)) continue;
      disposeChunk(ck);
      var bucket = buckets[ck];
      if (!bucket) continue;
      var parts = withNormals(MeshBuilder.build(bucket, Store.size, ed2.atlasMeta, { ao: aoOn, hiddenLayers: hidden }));
      ['opaque', 'cutout', 'translucent'].forEach(function (kind) {
        var geo = parts[kind];
        if (!geo) return;
        var mesh = new THREE.Mesh(geo, mats[kind]);
        mesh.matrixAutoUpdate = false;
        scene.add(mesh);
        if (!chunkMeshes[ck]) chunkMeshes[ck] = {};
        chunkMeshes[ck][kind] = mesh;
      });
    }
  }

  // ───────────────────────── camera ─────────────────────────
  function ensurePlayCamera() {
    if (playCamera) return playCamera;
    playCamera = new THREE.PerspectiveCamera(72, 1, 0.1, 420);
    playCamera.rotation.order = 'YXZ';
    return playCamera;
  }

  function layoutCamera() {
    var cam = ensurePlayCamera();
    var w = canvasEl && canvasEl.clientWidth ? canvasEl.clientWidth : window.innerWidth;
    var h = canvasEl && canvasEl.clientHeight ? canvasEl.clientHeight : window.innerHeight;
    cam.aspect = w / Math.max(1, h);
    cam.updateProjectionMatrix();
  }

  function applyPlayerCamera() {
    var cam = ensurePlayCamera();
    cam.position.set(player.x, player.y + EYE, player.z);
    cam.rotation.set(player.pitch, player.yaw, 0);
  }

  window.addEventListener('resize', function () { layoutCamera(); });



  // ───────────────────────── sky, sun, moon, stars, clouds, rain ─────────────────────────
  function makeGlowTexture(inner, outer) {
    var c = document.createElement('canvas'); c.width = c.height = 128;
    var g = c.getContext('2d');
    var grad = g.createRadialGradient(64, 64, 4, 64, 64, 64);
    grad.addColorStop(0, inner); grad.addColorStop(0.4, outer); grad.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = grad; g.fillRect(0, 0, 128, 128);
    var tex = new THREE.CanvasTexture(c); return tex;
  }

  function ensureSky() {
    if (sky) return;
    scene.fog = new THREE.Fog(0x6fa8dc, 60, 180);

    sunLight = new THREE.DirectionalLight(0xffffff, 1.0);
    sunLight.position.set(50, 80, 30);
    scene.add(sunLight);
    hemiLight = new THREE.HemisphereLight(0xbfe3ff, 0x3a3a2a, 0.55);
    scene.add(hemiLight);

    // stars
    var starGeo = new THREE.BufferGeometry();
    var starPos = [];
    for (var i = 0; i < 420; i++) {
      var theta = Math.random() * Math.PI * 2, phi = Math.random() * Math.PI * 0.42 + 0.05, r = 360;
      starPos.push(r * Math.cos(theta) * Math.sin(phi), r * Math.cos(phi), r * Math.sin(theta) * Math.sin(phi));
    }
    starGeo.setAttribute('position', new THREE.Float32BufferAttribute(starPos, 3));
    stars = new THREE.Points(starGeo, new THREE.PointsMaterial({ color: 0xffffff, size: 1.6, sizeAttenuation: false, transparent: true, opacity: 0, fog: false }));
    scene.add(stars);

    // sun & moon sprites
    sunSprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: makeGlowTexture('#fffbe0', '#ffd24d'), transparent: true, depthWrite: false, depthTest: false, fog: false }));
    sunSprite.scale.set(90, 90, 1);
    scene.add(sunSprite);
    moonSprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: makeGlowTexture('#f4f4ff', '#9aa4c0'), transparent: true, depthWrite: false, depthTest: false, fog: false }));
    moonSprite.scale.set(52, 52, 1);
    scene.add(moonSprite);

    // clouds — soft drifting quads
    cloudGroup = new THREE.Group();
    var cCanvas = document.createElement('canvas'); cCanvas.width = 256; cCanvas.height = 128;
    var g2 = cCanvas.getContext('2d');
    g2.clearRect(0, 0, 256, 128);
    for (var i = 0; i < 9; i++) {
      var cx = 30 + Math.random() * 196, cy = 30 + Math.random() * 60, r = 22 + Math.random() * 26;
      var gr = g2.createRadialGradient(cx, cy, 4, cx, cy, r);
      gr.addColorStop(0, 'rgba(255,255,255,0.95)');
      gr.addColorStop(1, 'rgba(255,255,255,0)');
      g2.fillStyle = gr;
      g2.beginPath(); g2.arc(cx, cy, r, 0, Math.PI * 2); g2.fill();
    }
    var cloudTex = new THREE.CanvasTexture(cCanvas);
    for (var j = 0; j < 14; j++) {
      var mat = new THREE.SpriteMaterial({ map: cloudTex, transparent: true, opacity: 0.82, depthWrite: false, fog: false });
      var spr = new THREE.Sprite(mat);
      spr.scale.set(26 + Math.random() * 18, 13 + Math.random() * 8, 1);
      spr.position.set(Math.random() * 140 - 38, 40 + Math.random() * 6, Math.random() * 140 - 38);
      cloudGroup.add(spr);
    }
    scene.add(cloudGroup);

    // rain particle system
    var rainGeo = new THREE.BufferGeometry();
    var rainPos = new Float32Array(150 * 3);
    for (var k = 0; k < 150; k++) resetRainDrop(rainPos, k, true);
    rainGeo.setAttribute('position', new THREE.BufferAttribute(rainPos, 3));
    rainPoints = new THREE.Points(rainGeo, new THREE.PointsMaterial({ color: 0xa8c8e8, size: 0.14, transparent: true, opacity: 0.85, fog: false }));
    rainPoints.visible = false;
    scene.add(rainPoints);

    sky = true;
  }

  function resetRainDrop(arr, i, randomY) {
    arr[i * 3] = player.x + (Math.random() - 0.5) * 26;
    arr[i * 3 + 1] = player.y + (randomY ? Math.random() * 15 : 13 + Math.random() * 3);
    arr[i * 3 + 2] = player.z + (Math.random() - 0.5) * 26;
  }

  function skyColors() {
    // dayTime 0 = midnight, 0.25 = sunrise, 0.5 = noon, 0.75 = sunset
    var t = dayTime * Math.PI * 2;
    var elev = Math.sin(t - Math.PI / 2); // positive during day
    var dayF = Math.max(0, Math.min(1, elev * 1.35 + 0.18));
    function lerp(a, b, f) { return Math.round(a + (b - a) * f); }
    var night = [4, 6, 18], day = [110, 168, 224];
    var fogDay = [126, 175, 222], fogNight = [8, 10, 22];
    var skyCol = [lerp(night[0], day[0], dayF), lerp(night[1], day[1], dayF), lerp(night[2], day[2], dayF)];
    var fogCol = [lerp(fogNight[0], fogDay[0], dayF), lerp(fogNight[1], fogDay[1], dayF), lerp(fogNight[2], fogDay[2], dayF)];
    return { dayF: dayF, elev: elev, skyCol: skyCol, fogCol: fogCol };
  }

  function applySky(dt) {
    ensureSky();
    if (cycleSpeed > 0) {
      dayTime += (dt * cycleSpeed) / CYCLE_SECONDS;
      if (dayTime >= 1) { dayTime -= 1; dayCount += 1; }
    }
    var sc = skyColors();
    var skyHex = (sc.skyCol[0] << 16) | (sc.skyCol[1] << 8) | sc.skyCol[2];
    var fogHex = (sc.fogCol[0] << 16) | (sc.fogCol[1] << 8) | sc.fogCol[2];
    renderer.setClearColor(skyHex, 1);
    scene.fog.color.setHex(fogHex);
    scene.fog.near = 70;
    scene.fog.far = 240;

    var warm = Math.max(0, 1 - Math.abs(sc.elev) * 3.2); // horizon warmth at dawn/dusk
    sunLight.color.setRGB(1, 1 - warm * 0.35, 1 - warm * 0.55);
    sunLight.intensity = 0.32 + 0.95 * Math.max(0, sc.elev);
    hemiLight.intensity = 0.38 + 0.5 * sc.dayF;

    var sunDir = { x: Math.cos(dayTime * Math.PI * 2), y: Math.sin(dayTime * Math.PI * 2 - Math.PI / 2), z: 0.35 };
    var len = Math.sqrt(sunDir.x * sunDir.x + sunDir.y * sunDir.y + sunDir.z * sunDir.z) || 1;
    sunSprite.position.set(player.x + (sunDir.x / len) * 330, player.y + (sunDir.y / len) * 330, player.z + (sunDir.z / len) * 330);
    moonSprite.position.set(player.x - (sunDir.x / len) * 330, player.y - (sunDir.y / len) * 330, player.z - (sunDir.z / len) * 330);
    sunSprite.visible = sunDir.y / len > -0.15;
    moonSprite.visible = -sunDir.y / len > -0.15;
    stars.material.opacity = Math.max(0, 0.9 * (1 - sc.dayF * 1.6));

    // sun light direction follows the sun (keeps lighting coherent)
    sunLight.position.set(player.x + sunDir.x * 60, player.y + Math.max(12, sunDir.y * 70), player.z + sunDir.z * 60);

    // clouds drift + wrap
    if (cloudGroup) {
      for (var i = 0; i < cloudGroup.children.length; i++) {
        var spr = cloudGroup.children[i];
        spr.position.x += dt * 1.15;
        if (spr.position.x > 120) {
          spr.position.x = -50;
          spr.position.z = Math.random() * 140 - 38;
        }
      }
    }

    // rain
    if (rainPoints) {
      rainPoints.visible = rainOn;
      if (rainOn) {
        var attr = rainPoints.geometry.getAttribute('position');
        var arr = attr.array;
        for (var d = 0; d < 150; d++) {
          arr[d * 3 + 1] -= dt * 27;
          arr[d * 3] += dt * 2.2;
          if (arr[d * 3 + 1] < player.y - 2) resetRainDrop(arr, d, false);
        }
        attr.needsUpdate = true;
      }
    }

    // clock chip
    var clockEl = document.getElementById('play-clock');
    if (clockEl) {
      var totalMinutes = ((dayTime % 1) * 1440) | 0;
      var hh = (totalMinutes / 60) | 0, mm = totalMinutes % 60;
      clockEl.textContent = 'Day ' + dayCount + ' · ' + (hh < 10 ? '0' : '') + hh + ':' + (mm < 10 ? '0' : '') + mm;
    }
  }

  // ───────────────────────── solidity & collision ─────────────────────────
  var LIQUID = { 'minecraft:water': true, 'minecraft:flowing_water': true, 'minecraft:lava': true, 'minecraft:flowing_lava': true };

  function isSolidCell(c) {
    if (!c) return false;
    if (LIQUID[c.id]) return false;
    return true;
  }
  function cellIsLiquid(c) { return !!c && !!LIQUID[c.id]; }

  function aabbCollides(nx, ny, nz) {
    var minX = Math.floor(nx - PLAYER_HALF), maxX = Math.floor(nx + PLAYER_HALF);
    var minY = Math.floor(ny), maxY = Math.floor(ny + PLAYER_H - 0.001);
    var minZ = Math.floor(nz - PLAYER_HALF), maxZ = Math.floor(nz + PLAYER_HALF);
    for (var x = minX; x <= maxX; x++) {
      for (var y = minY; y <= maxY; y++) {
        for (var z = minZ; z <= maxZ; z++) {
          if (y < 0) return true; // bedrock floor of the world
          if (!isSolidCell(Store.getCell(x, y, z))) continue;
          // cell box is [x, x+1) × [y, y+1) × [z, z+1)
          if (nx + PLAYER_HALF <= x || nx - PLAYER_HALF >= x + 1) continue;
          if (ny + PLAYER_H <= y || ny >= y + 1) continue;
          if (nz + PLAYER_HALF <= z || nz - PLAYER_HALF >= z + 1) continue;
          return true;
        }
      }
    }
    return false;
  }

  function headCell() {
    return Store.getCell(Math.floor(player.x), Math.floor(player.y + 1.2), Math.floor(player.z));
  }
  function feetCell() {
    return Store.getCell(Math.floor(player.x), Math.floor(player.y + 0.2), Math.floor(player.z));
  }

  function physics(dt) {
    var feet = feetCell(), head = headCell();
    player.inWater = cellIsLiquid(feet) || cellIsLiquid(head);

    // horizontal intent from input
    var fwd = 0, strafe = 0;
    if (keys['KeyW'] || keys['ArrowUp']) fwd += 1;
    if (keys['KeyS'] || keys['ArrowDown']) fwd -= 1;
    if (keys['KeyD']) strafe += 1;
    if (keys['KeyA']) strafe -= 1;
    if (joyActive) { fwd += -joyVec.y; strafe += joyVec.x; }
    var len = Math.hypot(fwd, strafe);
    if (len > 1) { fwd /= len; strafe /= len; }
    player.sprint = !!keys['ShiftLeft'];

    var speed = player.flying ? FLY : (player.sprint ? SPRINT : WALK);
    if (player.inWater && !player.flying) speed *= 0.62;
    var sinY = Math.sin(player.yaw), cosY = Math.cos(player.yaw);
    // forward is -Z when yaw=0
    var mx = (-sinY * fwd + cosY * strafe) * speed;
    var mz = (-cosY * fwd - sinY * strafe) * speed;

    // vertical
    if (player.flying) {
      var lift = 0;
      if (keys['Space'] || jumpHeld) lift += 1;
      if (keys['KeyC']) lift -= 1;
      player.vy = lift * FLY * 0.85;
    } else if (player.inWater) {
      player.vy -= GRAVITY * 0.26 * dt;
      if (keys['Space']) player.vy = Math.min(5.2, player.vy + 26 * dt * 3);
      player.vy = Math.max(-9, Math.min(6, player.vy));
      player.vy *= (1 - 1.6 * dt); // drag
    } else {
      player.vy -= GRAVITY * dt;
    }

    player.vx = mx; player.vz = mz;

    // integrate & resolve per axis
    var nx = player.x + player.vx * dt;
    if (!aabbCollides(nx, player.y, player.z)) player.x = nx; else player.vx = 0;
    var nz = player.z + player.vz * dt;
    if (!aabbCollides(player.x, player.y, nz)) player.z = nz; else player.vz = 0;

    var ny = player.y + player.vy * dt;
    var wasAirborne = !player.onGround;
    player.onGround = false;
    if (!aabbCollides(player.x, ny, player.z)) {
      player.y = ny;
    } else {
      if (player.vy < 0) player.onGround = true;
      player.vy = 0;
    }

    // jump
    if (jumpRequested > 0) {
      if (player.flying) player.vy = FLY * 0.85;
      else if (player.inWater) player.vy = 4.6;
      else if (player.onGround) player.vy = JUMP_VEL;
      jumpRequested = Math.max(0, jumpRequested - dt * 4);
    }

    // fell out of the world → respawn at spawn
    if (player.y < -8) respawn();

    // footsteps
    var horizontalSpeed = Math.hypot(player.vx, player.vz);
    if (horizontalSpeed > 1 && player.onGround && !player.flying) {
      SoundBank.play('step', { material: blockMaterialUnderFeet() });
    }
  }

  function blockMaterialUnderFeet() {
    var c = Store.getCell(Math.floor(player.x), Math.floor(player.y - 0.5), Math.floor(player.z));
    return SoundBank.materialOf(c ? c.id : 'minecraft:stone');
  }

  function respawn() {
    var sp = spawnFromWorld();
    player.x = sp.x; player.y = sp.y + 0.1; player.z = sp.z;
    player.vx = player.vy = player.vz = 0;
    UI.toast('Back to the surface');
  }

  function spawnFromWorld() {
    var cx = (Store.size.x / 2) | 0, cz = (Store.size.z / 2) | 0;
    for (var y = Store.size.y - 1; y >= 0; y--) {
      if (isSolidCell(Store.getCell(cx, y, cz))) {
        return { x: cx + 0.5, y: y + 1, z: cz + 0.5 };
      }
    }
    return { x: cx + 0.5, y: Store.size.y - 2, z: cz + 0.5 };
  }

  // ───────────────────────── voxel raycast (Amanatides & Woo) ─────────────────────────
  function raycastFromCamera(maxDist) {
    var cam = ensurePlayCamera();
    var origin = cam.position.clone();
    var dir = new THREE.Vector3(0, 0, -1).applyQuaternion(cam.quaternion).normalize();
    var s = Store.size;
    var ox = origin.x, oy = origin.y, oz = origin.z;
    var stepX = dir.x >= 0 ? 1 : -1, stepY = dir.y >= 0 ? 1 : -1, stepZ = dir.z >= 0 ? 1 : -1;
    var tDeltaX = Math.abs(1 / (dir.x || 1e-9)), tDeltaY = Math.abs(1 / (dir.y || 1e-9)), tDeltaZ = Math.abs(1 / (dir.z || 1e-9));
    var vx = Math.floor(ox), vy = Math.floor(oy), vz = Math.floor(oz);
    var tMaxX = (stepX > 0 ? (vx + 1 - ox) : (ox - vx)) * tDeltaX;
    var tMaxY = (stepY > 0 ? (vy + 1 - oy) : (oy - vy)) * tDeltaY;
    var tMaxZ = (stepZ > 0 ? (vz + 1 - oz) : (oz - vz)) * tDeltaZ;
    var face = [0, 0, 0], t = 0;
    for (var i = 0; i < 256; i++) {
      if (t > maxDist) return null;
      if (vx >= 0 && vy >= 0 && vz >= 0 && vx < s.x && vy < s.y && vz < s.z) {
        var c = Store.getCell(vx, vy, vz);
        if (c && !LIQUID[c.id]) {
          return { pos: [vx, vy, vz], normal: face.slice(), t: t, cell: c };
        }
      } else if (t > maxDist) return null;
      if (tMaxX < tMaxY && tMaxX < tMaxZ) { vx += stepX; t = tMaxX; tMaxX += tDeltaX; face = [-stepX, 0, 0]; }
      else if (tMaxY < tMaxZ) { vy += stepY; t = tMaxY; tMaxY += tDeltaY; face = [0, -stepY, 0]; }
      else { vz += stepZ; t = tMaxZ; tMaxZ += tDeltaZ; face = [0, 0, -stepZ]; }
    }
    return null;
  }

  // highlight box on the targeted block
  var targetBox = null;
  function updateTargetBox() {
    if (!scene) return;
    var hit = raycastFromCamera(REACH);
    if (!hit) { if (targetBox) targetBox.visible = false; return; }
    if (!targetBox) {
      var g = new THREE.BoxGeometry(1.002, 1.002, 1.002);
      var e = new THREE.EdgesGeometry(g);
      targetBox = new THREE.LineSegments(e, new THREE.LineBasicMaterial({ color: 0x101010 }));
      scene.add(targetBox);
    }
    targetBox.position.set(hit.pos[0] + 0.5, hit.pos[1] + 0.5, hit.pos[2] + 0.5);
    targetBox.visible = true;
  }

  // ───────────────────────── break / place ─────────────────────────
  var UNBREAKABLE = { 'minecraft:bedrock': true };

  function doBreak() {
    var hit = raycastFromCamera(REACH);
    if (!hit) return;
    if (UNBREAKABLE[hit.cell.id]) { UI.toast('Bedrock is unbreakable'); return; }
    breakBlockAt(hit);
  }

  // Bedrock-style placement: directional blocks face the player who placed them
  function orientForYaw(id, states, yaw) {
    var s = Object.assign({}, states);
    var fx = -Math.sin(yaw), fz = -Math.cos(yaw);
    var dir = Math.abs(fx) > Math.abs(fz) + 1e-9 ? (fx > 0 ? 0 : 1) : (fz > 0 ? 2 : 3); // 0 E · 1 W · 2 S · 3 N
    var cardinal = Math.abs(fx) > Math.abs(fz) ? (fx > 0 ? 'east' : 'west') : (fz > 0 ? 'south' : 'north');
    var stem = String(id).replace(/^minecraft:/, '');
    if (/stairs$/.test(stem) && 'weirdo_direction' in s) s.weirdo_direction = dir;
    else if (/trapdoor$/.test(stem) && 'direction' in s) s.direction = dir;
    else if (/(_door|fence_gate)$/.test(stem)) {
      if ('cardinal_direction' in s) s.cardinal_direction = cardinal;
      else if ('direction' in s) s.direction = dir;
    }
    return s;
  }

  function doPlace() {
    var hit = raycastFromCamera(REACH);
    var selectedId = (window.Editor && window.Editor.selectedBlock) || 'minecraft:oak_planks';
    if (difficulty === 'survival' && bagCount(selectedId) <= 0) {
      UI.toast('No ' + shortId(selectedId) + ' in your bag — go mine some (or switch to Creative)');
      return;
    }
    var states = window.Editor && window.Editor.selectedStates ? window.Editor.selectedStates : {};
    var statesCopy = {};
    for (var k in states) if (Object.prototype.hasOwnProperty.call(states, k)) statesCopy[k] = states[k];
    statesCopy = orientForYaw(selectedId, statesCopy, player.yaw);
    if (hit) {
      var stem0 = String(selectedId).replace(/^minecraft:/, '');
      if (/stairs$|trapdoor$/.test(stem0) && 'upside_down_bit' in statesCopy) {
        statesCopy.upside_down_bit = hit.normal[1] === -1; // place on ceilings upside-down
      } else if (/_slab$/.test(stem0) && 'vertical_half' in statesCopy) {
        statesCopy.vertical_half = hit.normal[1] === -1 ? 'top' : 'bottom';
      }
    }

    var tx, ty, tz;
    if (hit) {
      tx = hit.pos[0] + hit.normal[0];
      ty = hit.pos[1] + hit.normal[1];
      tz = hit.pos[2] + hit.normal[2];
    } else {
      // place a few blocks ahead if clicking the sky is still useful (flat/creative)
      var cam = ensurePlayCamera();
      var dir = new THREE.Vector3(0, 0, -1).applyQuaternion(cam.quaternion).normalize();
      tx = Math.floor(cam.position.x + dir.x * 4);
      ty = Math.floor(cam.position.y + dir.y * 4);
      tz = Math.floor(cam.position.z + dir.z * 4);
    }
    if (tx < 0 || ty < 0 || tz < 0 || tx >= Store.size.x || ty >= Store.size.y || tz >= Store.size.z) return;
    if (Store.getCell(tx, ty, tz)) { UI.toast('Occupied'); return; }
    // don't place a solid block inside the player's body
    if (Math.abs(player.x - (tx + 0.5)) < PLAYER_HALF + 0.5 &&
        Math.abs(player.z - (tz + 0.5)) < PLAYER_HALF + 0.5 &&
        player.y < ty + 1 && player.y + PLAYER_H > ty) {
      UI.toast('Too close to place here');
      return;
    }
    Store.setBlock(tx, ty, tz, selectedId, statesCopy);
    if (difficulty === 'survival') { bagTake(selectedId, 1); spendHunger(2); }
    var stemP = shortId(selectedId);
    if (/_door$/.test(stemP) && statesCopy && !statesCopy.upper_block_bit && ty + 1 < Store.size.y && !Store.getCell(tx, ty + 1, tz)) {
      var upperStates = {};
      for (var k2 in statesCopy) if (Object.prototype.hasOwnProperty.call(statesCopy, k2)) upperStates[k2] = statesCopy[k2];
      upperStates.upper_block_bit = true;
      Store.setBlock(tx, ty + 1, tz, selectedId, upperStates);
      rebuildSomeChunks([tx + ',' + (ty + 1) + ',' + tz]);
    }
    SoundBank.play('place', { material: SoundBank.materialOf(selectedId) });
    rebuildSomeChunks([tx + ',' + ty + ',' + tz]);
  }

  function spawnBreakParticles(x, y, z, blockId) {
    var mat = SoundBank.materialOf(blockId);
    var colors = { grass: 0x6abe30, gravel: 0xb7a78d, wood: 0x8a5a3b, stone: 0x8f8f8f };
    var col = colors[mat] || 0x8f8f8f;
    for (var i = 0; i < 9; i++) {
      var geo = new THREE.BoxGeometry(0.14, 0.14, 0.14);
      var m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: col }));
      m.position.set(x + 0.2 + Math.random() * 0.6, y + 0.2 + Math.random() * 0.6, z + 0.2 + Math.random() * 0.6);
      scene.add(m);
      particles.push({
        mesh: m,
        vx: (Math.random() - 0.5) * 3.4,
        vy: Math.random() * 4.2 + 1.2,
        vz: (Math.random() - 0.5) * 3.4,
        life: 0.75
      });
    }
  }

  function updateParticles(dt) {
    if (!particlesOn) {
      for (var j = particles.length - 1; j >= 0; j--) { scene.remove(particles[j].mesh); }
      particles.length = 0;
      return;
    }
    for (var i = particles.length - 1; i >= 0; i--) {
      var p = particles[i];
      p.vy -= 13 * dt;
      p.mesh.position.x += p.vx * dt;
      p.mesh.position.y += p.vy * dt;
      p.mesh.position.z += p.vz * dt;
      p.mesh.rotation.x += dt * 6;
      p.mesh.rotation.y += dt * 5;
      p.life -= dt;
      if (p.life <= 0 || p.mesh.position.y < player.y - 4) {
        scene.remove(p.mesh);
        p.mesh.geometry.dispose();
        p.mesh.material.dispose();
        particles.splice(i, 1);
      }
    }
  }

  // ───────────────────────── input: keyboard ─────────────────────────
  var FLY_DOUBLE_TAP_MS = 280;

  window.addEventListener('keydown', function (e) {
    if (!active) return;
    var tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
    var openDlg = document.querySelector('.dialog:not(.hidden)');
    if (openDlg) return; // a dialog owns the keyboard while open (ui.js closes it on Escape)
    keys[e.code] = true;

    if (e.code === 'Space') {
      e.preventDefault();
      if (!e.repeat) {
        jumpRequested = 1;
        // double-tap space toggles fly (creative classic)
        var now = Date.now();
        flyTapTimes = flyTapTimes.filter(function (t) { return now - t < FLY_DOUBLE_TAP_MS; });
        flyTapTimes.push(now);
        if (flyTapTimes.length >= 2) { toggleFly(); flyTapTimes = []; }
      }
      return;
    }
    if (e.code === 'KeyF') { toggleFly(); return; }
    if (e.code === 'KeyQ') { toggleAnchor(); return; }
    if (e.code === 'KeyG') { doFillBlock(); return; }
    if (e.code === 'KeyL') { doLineBlock(); return; }
    if (e.code === 'KeyO') { doSphereBlock(); return; }
    if (e.code === 'KeyR') { doReplaceBlock(); return; }
    if (e.code === 'KeyV') { doEyedropper(); return; }
    if (e.code === 'KeyB') { doCopyRegion(); return; }
    if (e.code === 'KeyH') { doCutRegion(); return; }
    if (e.code === 'KeyJ') { doPasteRegion(); return; }
    if (e.code === 'KeyX') { doEraseRegion(); return; }
    if (e.code === 'KeyT') { cyclePasteRotation(); return; }
    if (e.code === 'Period') { togglePasteMirror(); return; }
    if (e.code === 'KeyI') { openBag(); return; }
    if (e.code === 'Escape') {
      togglePauseMenu();
      e.stopPropagation(); // we consumed Escape — ui.js's global handler must not re-close the menu we just opened
      return;
    }
    if (e.code === 'KeyE') { exitPlay(); return; }
    var digit = parseInt(e.key, 10);
    if (digit >= 1 && digit <= 9) { selectHotbarSlot(digit - 1); return; }
  }, true); // capture so we see pre-close dialog state and never double-toggle the pause menu
  window.addEventListener('keyup', function (e) { keys[e.code] = false; });
  window.addEventListener('blur', function () { keys = {}; breakHeld = false; mineHeld = false; updateBreakRing(0); });

  function toggleFly() {
    player.flying = !player.flying;
    player.vy = 0;
    SoundBank.play('fly');
    var chip = document.getElementById('play-mode-chip');
    if (chip) {
      chip.textContent = player.flying ? 'Flying' : 'Walking';
      chip.classList.toggle('hidden', !player.flying);
    }
  }

  // ───────────────────────── input: mouse (pointer lock on desktop) ─────────────────────────
  var pointerLocked = false;
  var lockEngagedAt = 0;
  var inputBound = false;

  function setupMouse() {
    canvasEl.addEventListener('mousedown', function (e) {
      if (!active) return;
      if (!pointerLocked) {
        canvasEl.requestPointerLock && canvasEl.requestPointerLock();
        return;
      }
      if (e.button === 0) {
        if (difficulty === 'survival') { mineHeld = true; mineKey = null; mineProgress = 0; }
        else doBreak();
      } else if (e.button === 2) doPlace();
    });
    canvasEl.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    document.addEventListener('mouseup', function (e) { if (e.button === 0) mineHeld = false; });
    document.addEventListener('pointerlockchange', function () {
      pointerLocked = document.pointerLockElement === canvasEl;
      if (pointerLocked) lockEngagedAt = Date.now();
      var hint = document.getElementById('play-hint');
      if (hint) hint.classList.toggle('hidden', pointerLocked || isTouchDevice());
      // Esc (browser-reserved) releases pointer lock: surface the pause menu so the mouse is free
      if (!pointerLocked) { mineHeld = false; updateBreakRing(0); }
      if (!pointerLocked && active && !isTouchDevice()) openPauseMenu();
    });
    document.addEventListener('mousemove', function (e) {
      if (!active || !pointerLocked) return;
      // browsers flush stale deltas from the pre-lock position as giant synthetic mousemove events — skip them entirely
      if (Date.now() - lockEngagedAt < 300) return;
      var dmx = e.movementX || 0, dmy = e.movementY || 0;
      if (Math.abs(dmx) > 180 || Math.abs(dmy) > 180) return;
      player.yaw -= dmx * 0.0023;
      player.pitch -= (e.movementY || 0) * 0.0023;
      player.pitch = Math.max(-1.45, Math.min(1.45, player.pitch));
    });
    canvasEl.addEventListener('wheel', function (e) {
      // scroll switches hotbar slots instead of zooming in play mode
      if (!active) return;
      e.preventDefault();
      var dir = e.deltaY > 0 ? 1 : -1;
      selectHotbarSlot((selectedSlot + dir + 9) % 9);
    }, { passive: false });
  }

  function isTouchDevice() {
    return ('ontouchstart' in window) || navigator.maxTouchPoints > 0;
  }

  // ───────────────────────── input: touch (joystick + look drag + buttons) ─────────────────────────
  var stickEl = null, stickNub = null;

  function setupTouch() {
    var zone = document.getElementById('touch-zone');
    stickEl = document.getElementById('stick');
    stickNub = document.getElementById('stick-nub');

    zone.addEventListener('touchstart', function (e) {
      if (!active) return;
      for (var i = 0; i < e.changedTouches.length; i++) {
        var t = e.changedTouches[i];
        // left 45% of the screen = movement stick
        if (t.clientX < window.innerWidth * 0.45 && joyId === -1) {
          joyId = t.identifier; joyActive = true;
          joyOrigin = { x: t.clientX, y: t.clientY };
          joyVec = { x: 0, y: 0 };
          stickEl.style.left = (t.clientX - 60) + 'px';
          stickEl.style.top = (t.clientY - 60) + 'px';
          stickEl.classList.add('on');
        } else if (lookId === -1) {
          lookId = t.identifier;
          lookLast = { x: t.clientX, y: t.clientY };
        }
      }
      e.preventDefault();
    }, { passive: false });

    zone.addEventListener('touchmove', function (e) {
      if (!active) return;
      for (var i = 0; i < e.changedTouches.length; i++) {
        var t = e.changedTouches[i];
        if (t.identifier === joyId) {
          var dx = t.clientX - joyOrigin.x, dy = t.clientY - joyOrigin.y;
          var d = Math.hypot(dx, dy), max = 52;
          var cl = d > max ? max / d : 1;
          joyVec = { x: (dx * cl) / max, y: (dy * cl) / max };
          stickNub.style.transform = 'translate(' + (dx * cl) + 'px,' + (dy * cl) + 'px)';
        } else if (t.identifier === lookId) {
          var lx = t.clientX - lookLast.x, ly = t.clientY - lookLast.y;
          lookLast = { x: t.clientX, y: t.clientY };
          player.yaw -= lx * 0.0042;
          player.pitch -= ly * 0.0042;
          player.pitch = Math.max(-1.45, Math.min(1.45, player.pitch));
        }
      }
      e.preventDefault();
    }, { passive: false });

    function touchEnd(e) {
      for (var i = 0; i < e.changedTouches.length; i++) {
        var t = e.changedTouches[i];
        if (t.identifier === joyId) {
          joyId = -1; joyActive = false; joyVec = { x: 0, y: 0 };
          stickEl.classList.remove('on');
          stickNub.style.transform = 'translate(0px,0px)';
        } else if (t.identifier === lookId) {
          lookId = -1;
        }
      }
      e.preventDefault();
    }
    zone.addEventListener('touchend', touchEnd, { passive: false });
    zone.addEventListener('touchcancel', touchEnd, { passive: false });

    // action buttons
    (function bindBreakButton() {
      var el = document.getElementById('btn-play-break');
      if (!el) return;
      var on = function (e) {
        e.preventDefault(); e.stopPropagation();
        if (!active) return;
        if (difficulty === 'survival') { mineHeld = true; mineKey = null; mineProgress = 0; }
        else { doBreak(); breakHeld = true; breakTimer = 0.32; }
      };
      var off = function (e) {
        if (e) { e.preventDefault(); e.stopPropagation(); }
        mineHeld = false; breakHeld = false;
      };
      el.addEventListener('touchstart', on, { passive: false });
      el.addEventListener('touchend', off, { passive: false });
      el.addEventListener('touchcancel', off, { passive: false });
      el.addEventListener('mousedown', on);
      el.addEventListener('mouseup', off);
      el.addEventListener('mouseleave', off);
    })();
    bindTapButton('btn-play-place', function () { doPlace(); });
    var jumpBtn = document.getElementById('btn-play-jump');
    if (jumpBtn) {
      var jOn = function (e) { e.preventDefault(); e.stopPropagation(); if (!active) return; jumpHeld = true; if (!player.flying) jumpRequested = 1; };
      var jOff = function (e) { if (e) { e.preventDefault(); e.stopPropagation(); } jumpHeld = false; };
      jumpBtn.addEventListener('touchstart', jOn, { passive: false });
      jumpBtn.addEventListener('touchend', jOff, { passive: false });
      jumpBtn.addEventListener('touchcancel', jOff, { passive: false });
      jumpBtn.addEventListener('mousedown', jOn);
      jumpBtn.addEventListener('mouseup', jOff);
      jumpBtn.addEventListener('mouseleave', jOff);
    }
    bindTapButton('btn-play-fly', function () { toggleFly(); });
  }

  function bindTapButton(id, fn) {
    var el = document.getElementById(id);
    if (!el) return;
    var handler = function (e) { e.preventDefault(); e.stopPropagation(); if (active) fn(); };
    el.addEventListener('touchstart', handler, { passive: false });
    el.addEventListener('mousedown', handler);
  }

  function bindHoldButton(id, fn, repeat) {
    var el = document.getElementById(id);
    if (!el) return;
    var on = function (e) { e.preventDefault(); e.stopPropagation(); if (!active) return; breakHeld = true; fn(); breakTimer = 0.32; };
    var off = function (e) { if (e) { e.preventDefault(); e.stopPropagation(); } breakHeld = false; };
    el.addEventListener('touchstart', on, { passive: false });
    el.addEventListener('touchend', off, { passive: false });
    el.addEventListener('touchcancel', off, { passive: false });
    el.addEventListener('mousedown', on);
    el.addEventListener('mouseup', off);
    el.addEventListener('mouseleave', off);
  }

  // ───────────────────────── hotbar ─────────────────────────
  var HOTBAR_DEFAULTS = ['minecraft:oak_planks', 'minecraft:stone', 'minecraft:dirt', 'minecraft:cobblestone', 'minecraft:glass', 'minecraft:oak_log', 'minecraft:torch', 'minecraft:oak_leaves', 'minecraft:grass'];

  function hotbarIds() {
    var favs = [];
    try { favs = JSON.parse(localStorage.getItem('ss-favorites') || '[]'); } catch (e) { favs = []; }
    var ids = [];
    for (var i = 0; i < favs.length && ids.length < 9; i++) {
      if (ids.indexOf(favs[i]) < 0) ids.push(favs[i]);
    }
    for (var j = 0; j < HOTBAR_DEFAULTS.length && ids.length < 9; j++) {
      if (ids.indexOf(HOTBAR_DEFAULTS[j]) < 0) ids.push(HOTBAR_DEFAULTS[j]);
    }
    return ids.slice(0, 9);
  }

  function drawBlockIcon(canvas, blockId) {
    var ed = global.__editor || {};
    var meta = ed.atlasMeta, img = ed.atlasImg;
    var g = canvas.getContext('2d');
    g.clearRect(0, 0, canvas.width, canvas.height);
    if (!meta || !img || !meta.blocks || !meta.blocks[blockId]) {
      g.fillStyle = '#333'; g.fillRect(0, 0, canvas.width, canvas.height);
      return;
    }
    var info = meta.blocks[blockId];
    var cell = (info.faces && (info.faces.up != null ? info.faces.up : info.faces.north));
    if (cell == null) cell = 0;
    var col = cell % meta.cols, row = (cell / meta.cols) | 0;
    var sx = col * meta.cell + meta.pad, sy = row * meta.cell + meta.pad;
    g.imageSmoothingEnabled = false;
    g.drawImage(img, sx, sy, meta.tile, meta.tile, 0, 0, canvas.width, canvas.height);
  }

  function blockLabel(blockId) {
    var ed = global.__editor || {};
    var entry = ed.catalogById && ed.catalogById[blockId];
    return entry ? entry.name : blockId.replace(/^minecraft:/, '').replace(/_/g, ' ');
  }

  function renderHotbar() {
    var bar = document.getElementById('hotbar');
    if (!bar) return;
    var ids = hotbarIds();
    bar.innerHTML = '';
    ids.forEach(function (id, i) {
      var slot = document.createElement('button');
      slot.className = 'hotbar-slot' + (i === selectedSlot ? ' active' : '');
      slot.setAttribute('data-block', id);
      var num = document.createElement('span');
      num.className = 'hotbar-num';
      num.textContent = String(i + 1);
      var cv = document.createElement('canvas');
      cv.width = 42; cv.height = 42;
      drawBlockIcon(cv, id);
      slot.appendChild(num);
      slot.appendChild(cv);
      slot.title = blockLabel(id);
      slot.addEventListener('click', function () { selectHotbarSlot(i); });
      bar.appendChild(slot);
    });
    // 10th tile: “+” opens the full block picker (or shows the currently placed custom pick)
    var more = document.createElement('button');
    more.className = 'hotbar-slot hotbar-more' + (pickedBlockId ? ' filled' : '');
    if (pickedBlockId) {
      var cv2 = document.createElement('canvas');
      cv2.width = 42; cv2.height = 42;
      drawBlockIcon(cv2, pickedBlockId);
      more.appendChild(cv2);
      more.setAttribute('data-block', pickedBlockId);
      more.title = 'Current pick: ' + blockLabel(pickedBlockId) + ' — click to choose another';
    } else {
      more.textContent = '+';
      more.title = 'Place any block…';
    }
    more.addEventListener('click', openBlockPicker);
    bar.appendChild(more);

    var nameEl = document.getElementById('play-block-name');
    if (nameEl) nameEl.textContent = pickedBlockId ? blockLabel(pickedBlockId) : blockLabel(ids[selectedSlot]);
  }

  function selectHotbarSlot(i) {
    selectedSlot = i;
    pickedBlockId = null;
    var ids = hotbarIds();
    var bar = document.getElementById('hotbar');
    if (bar) {
      var slots = bar.querySelectorAll('.hotbar-slot');
      slots.forEach(function (s, idx) { s.classList.toggle('active', idx === i); });
    }
    var nameEl = document.getElementById('play-block-name');
    if (nameEl && ids[i]) nameEl.textContent = blockLabel(ids[i]);
    if (window.UI && window.UI.selectBlock && ids[i]) window.UI.selectBlock(ids[i], true);
    SoundBank.play('click');
  }

  // keep the hotbar highlight in sync when changed via the palette instead of keys
  function pollHotbarSync() {
    hotbarPoll += 1;
    if (hotbarPoll % 20 !== 0) return;
    var sel = window.Editor && window.Editor.selectedBlock;
    if (!sel) return;
    if (pickedBlockId && sel !== pickedBlockId) { pickedBlockId = null; renderHotbar(); }
    var ids = hotbarIds();
    var idx = ids.indexOf(sel);
    if (idx >= 0 && idx !== selectedSlot) {
      selectedSlot = idx;
      var bar = document.getElementById('hotbar');
      if (bar) {
        var slots = bar.querySelectorAll('.hotbar-slot');
        slots.forEach(function (s, i2) { s.classList.toggle('active', i2 === idx); });
      }
      var nameEl = document.getElementById('play-block-name');
      if (nameEl) nameEl.textContent = blockLabel(sel);
    }
  }

  // ───────────────────────── world creation ─────────────────────────
  var pendingWorldKind = 'terrain';

  function readSeedInput() {
    var el = document.getElementById('nw-seed');
    var raw = el ? el.value.trim() : '';
    if (/^\d+$/.test(raw)) return (parseInt(raw, 10) >>> 0) || 1;
    // hash arbitrary text seeds
    var h = 2166136261;
    for (var i = 0; i < raw.length; i++) {
      h ^= raw.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0) || 1;
  }

  function diceSeed() {
    var el = document.getElementById('nw-seed');
    if (el) el.value = String((Math.random() * 4294967295) >>> 0);
  }

  function backupCurrentCanvas() {
    try {
      var idx = JSON.parse(localStorage.getItem('ss-saves') || '{}');
      idx['Autosave — pre-play backup'] = { updated: Date.now(), json: Store.serialize() };
      localStorage.setItem('ss-saves', JSON.stringify(idx));
      return true;
    } catch (e) {
      console.warn('pre-play backup failed', e);
      return false;
    }
  }

  function generateWorld(kind) {
    var seed = readSeedInput();
    var gen = null;
    if (kind === 'terrain') {
      gen = WorldGen.generateTerrainCells(seed);
      worldName = 'Terrain #' + seed;
    } else if (kind === 'flat') {
      gen = WorldGen.generateFlatCells();
      worldName = 'Superflat';
    } else if (kind === 'garden') {
      gen = WorldGen.generateGardenCells();
      worldName = 'Garden flat';
    } else if (kind === 'desert') {
      gen = WorldGen.generateDesertCells(seed);
      worldName = 'Desert #' + seed;
    } else if (kind === 'mountains') {
      gen = WorldGen.generateMountainCells(seed);
      worldName = 'Mountains #' + seed;
    } else if (kind === 'icecaves') {
      gen = WorldGen.generateIceCavesCells(seed);
      worldName = 'Ice Caves #' + seed;
    } else if (kind === 'dappled') {
      gen = WorldGen.generateDappledForestCells(seed);
      worldName = 'Dappled Forest #' + seed;
    }
    if (!gen) return;

    clearAnchor();
    pickedBlockId = null;
    backupCurrentCanvas();
    Store.setWorldBounds(gen.size.x, gen.size.y, gen.size.z);
    Store.clearAll();
    Store.bulkLoad(gen.cells);  // one atomicEdit, undo history dropped afterwards
    worldKind = kind;
    worldSeed = seed;
    dayTime = kind === 'terrain' ? 0.3 : 0.45;
    dayCount = 1;

    var spawn = gen.spawn;
    player.x = spawn.x; player.y = spawn.y + 0.05; player.z = spawn.z;
    player.vx = player.vy = player.vz = 0;
    player.flying = false;
    fallPeakY = null;
    spawnHome = { x: spawn.x, y: spawn.y + 0.05, z: spawn.z };
    if (difficulty === 'survival') {
      bagAdd('minecraft:pumpkin', 12, true);
      bagAdd('minecraft:oak_planks', 16, true);
      bagAdd('minecraft:cobblestone', 8, true);
    }
    var chip = document.getElementById('play-mode-chip');
    if (chip) chip.classList.add('hidden');

    rebuildAllChunks();
    updateWorldChip();
    UI.toast(worldName + ' created' + (difficulty === 'survival' ? ' — survival kit: 12 pumpkins · 16 planks · 8 cobblestone' : ''));
    SoundBank.play('world');
  }

  function updateWorldChip() {
    var el = document.getElementById('play-world-chip');
    if (el) el.textContent = (worldName || 'Structure') + ' · ' + Store.cellCount().toLocaleString() + ' blocks';
  }

  // ───────────────────────── block picker (any block, full catalog) ─────────────────────────
  function openBlockPicker() {
    var dlg = document.getElementById('dialog-blockpick');
    if (!dlg) return;
    renderBlockPickGrid('');
    UI.openDialog('dialog-blockpick');
    var input = document.getElementById('blockpick-search');
    if (input) {
      input.value = '';
      setTimeout(function () { input.focus(); }, 80);
      if (!input._ptBound) {
        input._ptBound = true;
        input.addEventListener('input', function () { renderBlockPickGrid(input.value); });
      }
    }
  }
  function renderBlockPickGrid(filter) {
    var grid = document.getElementById('blockpick-grid');
    if (!grid) return;
    var byId = (window.__editor && window.__editor.catalogById) || {};
    var q = String(filter || '').trim().toLowerCase().replace(/[_-]+/g, ' ');
    var matches = [];
    for (var id in byId) {
      if (!Object.prototype.hasOwnProperty.call(byId, id)) continue;
      var b = byId[id];
      if (b.render === 'invisible') continue;
      var nm = String((b.name || '') + ' ' + id).toLowerCase().replace(/[_-]+/g, ' ');
      if (!q || nm.indexOf(q) !== -1) matches.push(b);
      if (matches.length >= 96) break;
    }
    matches.sort(function (a, b2) { return String(a.name).localeCompare(String(b2.name)); });
    grid.innerHTML = '';
    if (!matches.length) {
      grid.innerHTML = '<div class="bp-name" style="grid-column:1/-1;padding:16px">No blocks match “' + q + '”</div>';
      return;
    }
    matches.forEach(function (b) {
      var btn = document.createElement('button');
      btn.className = 'bp-tile';
      btn.title = b.id;
      var cv = document.createElement('canvas');
      cv.width = 36; cv.height = 36;
      drawBlockIcon(cv, b.id);
      var nm = document.createElement('span');
      nm.className = 'bp-name';
      nm.textContent = b.name || b.id.replace(/^minecraft:/, '');
      btn.appendChild(cv);
      btn.appendChild(nm);
      btn.addEventListener('click', function () {
        if (window.UI && window.UI.selectBlock) window.UI.selectBlock(b.id, true);
        pickedBlockId = b.id;
        UI.closeDialogs();
        renderHotbar();
        var nameEl = document.getElementById('play-block-name');
        if (nameEl) nameEl.textContent = blockLabel(b.id);
        SoundBank.play('click');
      });
      grid.appendChild(btn);
    });
  }

  // ───────────────────────── enter / exit ─────────────────────────
  var needsNewWorldDialog = true;

  function enterPlay() {
    if (active) return;
    if (!global.__editor) { console.error('play mode needs the editor host'); return; }
    var ed = global.__editor;
    scene = ed.scene; renderer = ed.renderer; canvasEl = ed.canvas;
    active = true;
    document.body.classList.add('play-mode');
    ensurePlayCamera();
    layoutCamera();
    if (ed.hideForPlay) ed.hideForPlay();

    ensureSky();
    rebuildAllChunks();
    updateWorldChip();
    renderHotbar();

    var spawn = spawnFromWorld();
    // keep the player where they were if the world is unchanged; else use spawn
    if (!enterPlay._placed) {
      player.x = spawn.x; player.y = spawn.y + 0.05; player.z = spawn.z;
      player.yaw = Math.PI * 0.75; player.pitch = -0.05;
      enterPlay._placed = true;
    }
    applyPlayerCamera();
    loadDifficulty(); loadVitals(); loadBag(); loadClipboard();
    spawnHome = { x: player.x, y: player.y, z: player.z };
    bindPlaySettings();
    applyPlayPrefs();
    renderVitals();
    updateModeBtn();

    var hint = document.getElementById('play-hint');
    if (hint) hint.classList.toggle('hidden', isTouchDevice());
    if (needsNewWorldDialog && Store.cellCount() === 0) {
      openNewWorldDialog();
    } else {
      UI.toast('Play mode — WASD move · Space jump · F fly · Esc pause');
    }
    if (!inputBound && canvasEl) { inputBound = true; setupMouse(); setupTouch(); }
    SoundBank.init();
  }

  function teardownSky() {
    if (!scene) return;
    [sunLight, hemiLight, stars, sunSprite, moonSprite, cloudGroup, rainPoints].forEach(function (obj) {
      if (obj) scene.remove(obj);
    });
    if (stars) { stars.geometry.dispose(); stars.material.dispose(); }
    if (rainPoints) { rainPoints.geometry.dispose(); rainPoints.material.dispose(); }
    if (sunLight || hemiLight) { /* lights need no dispose */ }
    sky = null; stars = null; sunSprite = null; moonSprite = null;
    cloudGroup = null; rainPoints = null; sunLight = null; hemiLight = null;
  }

  function exitPlay() {
    mineHeld = false;
    updateBreakRing(0);
    saveVitals(); saveBag();
    if (!active) return;
    active = false;
    document.body.classList.remove('play-mode');
    disposeAllChunks();
    teardownSky();
    clearAnchor();
    pickedBlockId = null;
    if (anchorHelper) { anchorHelper.visible = false; if (scene) scene.remove(anchorHelper); anchorHelper = null; }
    if (targetBox) targetBox.visible = false;
    closePauseMenu();
    closeDialogEl('dialog-newworld');
    if (global.__editor && global.__editor.showAfterPlay) global.__editor.showAfterPlay();
  }

  function isActive() { return active; }

  function activeCamera() {
    if (!active) return null;
    var cam = ensurePlayCamera();
    applyPlayerCamera();
    return cam;
  }


  // ───────────────────────── survival: vitals, bag, difficulty, prefs ─────────────────────────
  var FOODS = { 'minecraft:pumpkin': 3, 'minecraft:melon_block': 3, 'minecraft:cake': 8 };
  var MAX_BAG_SLOTS = 27, MAX_STACK = 64;

  var difficulty = 'creative';       // persisted 'ss-play-difficulty'
  var hp = 20, hunger = 20;
  var regenTimer = 0, starvingTimer = 0, hungerTrickle = 0;
  var fallPeakY = null;
  var inWaterPrev = false, breathTimer = 0, drownTimer = 0;
  var mineHeld = false, mineKey = null, mineProgress = 0, mineToastAt = 0;
  var bag = {};                      // id -> count, persisted 'ss-play-bag'
  var spawnHome = null;              // respawn point = world spawn
  var playPrefs = null;              // { fov, sens, xhair, clouds, particles, touch }
  var particlesOn = true, playerSens = 0.0023;

  // builder clipboard (persisted 'ss-play-clipboard')
  var clipboard = null;              // { cells: [{dx,dy,dz,id,states}], rot: 0-3, mirror: bool }

  function clampN(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function shortId(id) { return String(id).replace(/^minecraft:/, ''); }

  function hardnessOf(id) {
    var t = shortId(id);
    if (t === 'bedrock') return Infinity;
    if (/_ore$|_block$/.test(t) && /coal_ore|iron_ore|gold_ore|diamond_ore|emerald_ore|lapis|redstone|netherite|ancient_debris/.test(t)) return 5.2;
    if (/obsidian|ancient_debris/.test(t)) return 11;
    if (/glass/.test(t)) return 0.4;
    if (/stone|cobblestone|sandstone|brick/.test(t)) return 3.4;
    if (/leaves|tallgrass|fern|flower|dandelion|poppy|daisy|cornflower|grass$/.test(t)) return 1.0;
    if (/dirt|sand|gravel|snow|pumpkin|melon|hay_block|farmland|sapling|cake/.test(t)) return 1.1;
    if (/planks|log|stem|door|trapdoor|fence|gate|slab|stairs|wall|bookshelf|crafting_table|chest|ladder/.test(t)) return 1.4;
    return 1.6;
  }

  function dropsFor(id) {
    var t = shortId(id);
    if (t === 'stone') return [{ id: 'minecraft:cobblestone', n: 1 }];
    if (t.indexOf('leaves') !== -1) return Math.random() < 0.12 ? [{ id: 'minecraft:oak_sapling', n: 1 }] : [];
    if (t === 'grass' || t === 'tallgrass' || t === 'fern' || /poppy|dandelion|daisy|cornflower|oxeye/.test(t)) return [];
    return [{ id: id, n: 1 }];
  }

  function loadVitals() {
    try {
      var v = JSON.parse(localStorage.getItem('ss-play-vitals') || 'null');
      if (v && isFinite(v.hp) && isFinite(v.hunger)) { hp = clampN(Math.round(v.hp), 0, 20); hunger = clampN(Math.round(v.hunger), 0, 20); return; }
    } catch (e) { /* fresh */ }
    hp = 20; hunger = 20;
  }
  function saveVitals() {
    try { localStorage.setItem('ss-play-vitals', JSON.stringify({ hp: hp, hunger: hunger })); } catch (e) { /* quota */ }
  }
  function loadBag() {
    try { var b = JSON.parse(localStorage.getItem('ss-play-bag') || '{}'); bag = (b && typeof b === 'object') ? b : {}; }
    catch (e) { bag = {}; }
  }
  function saveBag() {
    try { localStorage.setItem('ss-play-bag', JSON.stringify(bag)); } catch (e) { /* quota */ }
  }
  function bagCount(id) { return bag[id] | 0; }
  function bagAdd(id, n, silent) {
    if (!n || n <= 0) return false;
    if (!bag[id] && Object.keys(bag).length >= MAX_BAG_SLOTS) { if (!silent) UI.toast('Your bag is full!'); return false; }
    bag[id] = Math.min(MAX_STACK * 99, (bag[id] | 0) + n);
    saveBag();
    return true;
  }
  function bagTake(id, n) {
    n = n || 1;
    if (bagCount(id) < n) return false;
    bag[id] -= n;
    if (bag[id] <= 0) delete bag[id];
    saveBag();
    return true;
  }
  function dropToBag(blockId) {
    var drops = dropsFor(blockId);
    for (var i = 0; i < drops.length; i++) bagAdd(drops[i].id, drops[i].n, true);
  }
  function loadClipboard() {
    try {
      var c = JSON.parse(localStorage.getItem('ss-play-clipboard') || 'null');
      if (c && Array.isArray(c.cells) && c.cells.length) clipboard = c;
    } catch (e) { clipboard = null; }
  }
  function saveClipboard() {
    try {
      if (clipboard) localStorage.setItem('ss-play-clipboard', JSON.stringify(clipboard));
      else localStorage.removeItem('ss-play-clipboard');
    } catch (e) { /* quota — clipboard just won't persist */ }
  }

  // ── hearts / drumsticks HUD ──
  var HEART_PATH = 'M12 21s-7.6-4.9-10-9.4C.4 7.9 3 4.4 6.9 4.4c2.2 0 3.9 1.2 5.1 3 1.2-1.8 2.9-3 5.1-3 3.9 0 6.5 3.5 4.9 7.2C19.6 16.1 12 21 12 21z';
  var DRUM_PATH = 'M15.8 2a6.4 6.4 0 0 0-6.3 7.5l-5 5A2.7 2.7 0 1 0 8.4 17l5-5A6.4 6.4 0 1 0 15.8 2z';
  function sbarIcon(kind, level, uid) {
    var fill = kind === 'heart' ? '#ff5c5c' : '#e3a857';
    var bg = 'rgba(32,16,10,.78)';
    var edge = '#2a0d06';
    var path = kind === 'heart' ? HEART_PATH : DRUM_PATH;
    var inner;
    if (level === 2) inner = '<path d="' + path + '" fill="' + fill + '" stroke="' + edge + '" stroke-width="1.7"/>';
    else if (level === 1) inner = '<defs><linearGradient id="' + uid + '"><stop offset="50%" stop-color="' + fill + '"/><stop offset="50%" stop-color="' + bg + '"/></linearGradient></defs><path d="' + path + '" fill="url(#' + uid + ')" stroke="' + edge + '" stroke-width="1.7"/>';
    else inner = '<path d="' + path + '" fill="' + bg + '" stroke="' + edge + '" stroke-width="1.7"/>';
    return '<span class="sbar-slot"><svg viewBox="0 0 24 24">' + inner + '</svg></span>';
  }
  function renderVitals() {
    var bar = document.getElementById('survival-bar');
    var show = difficulty === 'survival';
    if (bar) bar.classList.toggle('show', show);
    if (!show) return;
    var h = '', d = '';
    for (var i = 0; i < 10; i++) {
      var lvl = hp >= (i + 1) * 2 ? 2 : (hp === i * 2 + 1 ? 1 : 0);
      h += sbarIcon('heart', lvl, 'hg' + i);
      var gl = hunger >= (i + 1) * 2 ? 2 : (hunger === i * 2 + 1 ? 1 : 0);
      d += sbarIcon('drum', gl, 'dg' + i);
    }
    var hr = document.getElementById('hearts-row'), dr = document.getElementById('drumsticks-row');
    if (hr) hr.innerHTML = h;
    if (dr) dr.innerHTML = d;
  }
  function saveVitalsAndRender() { saveVitals(); renderVitals(); }
  function spendHunger(n) { hunger = clampN(hunger - n, 0, 20); saveVitalsAndRender(); }
  function addHunger(n) { hunger = clampN(hunger + n, 0, 20); saveVitalsAndRender(); }
  function damagePlayer(n, cause) {
    if (difficulty !== 'survival') return;
    hp = Math.max(0, hp - Math.max(1, Math.round(n)));
    SoundBank.play('hurt');
    if (hp <= 0) die(cause); else saveVitalsAndRender();
  }
  function die(cause) {
    UI.toast('You died' + (cause ? ' — ' + cause : '') + '. Respawned at the world spawn.');
    var s = spawnHome || { x: Store.size.x / 2, y: 8, z: Store.size.z / 2 };
    player.x = s.x; player.y = s.y + 0.05; player.z = s.z;
    player.vx = player.vy = player.vz = 0;
    fallPeakY = null; mineHeld = false; mineKey = null; mineProgress = 0; updateBreakRing(0);
    hp = 20; hunger = 20;
    saveVitalsAndRender();
  }

  function updateBreakRing(p) {
    var ring = document.getElementById('break-ring');
    if (!ring) return;
    if (!(p > 0)) { ring.classList.remove('show'); return; }
    ring.classList.add('show');
    ring.style.setProperty('--p', Math.min(100, Math.round(p * 100)) + '%');
  }

  function isDoorStem(stem) { return /(_door|fence_gate|trapdoor)$/.test(stem); }

  function breakBlockAt(hit) {
    if (UNBREAKABLE[hit.cell.id]) { UI.toast('Bedrock is unbreakable'); return; }
    var x = hit.pos[0], y = hit.pos[1], z = hit.pos[2];
    var id = hit.cell.id;
    var stem = shortId(id);
    if (/_door$/.test(stem) && hit.cell.states && 'upper_block_bit' in hit.cell.states) {
      var dy = hit.cell.states.upper_block_bit ? -1 : 1;
      var other = Store.getCell(x, y + dy, z);
      if (other && other.id === id) Store.setBlock(x, y + dy, z, null);
    }
    spawnBreakParticles(x, y, z, id);
    Store.setBlock(x, y, z, null);
    SoundBank.play('break', { material: SoundBank.materialOf(id) });
    if (difficulty === 'survival') {
      dropToBag(id);
      spendHunger(3);
    }
    rebuildSomeChunks([x + ',' + y + ',' + z]);
  }

  function headInWater() {
    var head = headCell();
    return !!(head && cellIsLiquid(head));
  }

  // ── 1.26 Deep Freeze mechanics state ──
  var brittleStand = 0;          // seconds standing on brittle ice (stage = per whole second, shatter at 3)
  var icicleTrack = [];          // [[x, y, z], ...] every icicle currently in the world
  var icicleScanT = 0;           // timer: rebuild icicleTrack from Store cells
  var icicleScannedOnce = false; // first survival tick does a full scan (covers new worlds & structure worlds)
  var icicleGrowT = 0;           // timer: growth pass
  function scanIcicles() {
    icicleTrack = [];
    var cells = Store.cells;
    var keys = Object.keys(cells);
    for (var i = 0; i < keys.length; i++) {
      var c = cells[keys[i]];
      if (c && c.id === 'minecraft:icicle') {
        var p = keys[i].split(',');
        icicleTrack.push([+p[0], +p[1], +p[2]]);
      }
    }
  }
  var ICICLE_STAGES = ['tip', 'frustum', 'middle', 'base'];
  function growSomeIcicle() {
    var hanging = [];
    for (var i = 0; i < icicleTrack.length; i++) {
      var cell = Store.getCell(icicleTrack[i][0], icicleTrack[i][1], icicleTrack[i][2]);
      if (cell && cell.states && cell.states.hanging) hanging.push([icicleTrack[i], cell]);
    }
    if (!hanging.length) return;
    var pick = hanging[(Math.random() * hanging.length) | 0];
    var t = pick[1], s = t.states || {};
    var stage = ICICLE_STAGES.indexOf(String(s.dripstone_thickness || 'tip'));
    if (stage < 0) stage = 0;
    // grow downward at the tip: push a fresh tip into the air below and demote this cell
    if (stage === 0) {
      var bx = pick[0][0], by = pick[0][1] - 1, bz = pick[0][2];
      if (by >= 0 && !Store.isSolid(bx, by, bz)) {
        Store.setBlock(bx, by, bz, 'minecraft:icicle', { hanging: true, attached_bit: false, dripstone_thickness: 'tip' });
        Store.setBlock(pick[0][0], pick[0][1], pick[0][2], 'minecraft:icicle', { hanging: true, attached_bit: !!s.attached_bit, dripstone_thickness: 'frustum' });
        icicleTrack.push([bx, by, bz]);
        return;
      }
    }
    if (stage < ICICLE_STAGES.length - 1 && Math.random() < 0.5) {
      var next = ICICLE_STAGES[stage + 1];
      Store.setBlock(pick[0][0], pick[0][1], pick[0][2], 'minecraft:icicle',
        { hanging: true, attached_bit: !!s.attached_bit, dripstone_thickness: next });
    }
  }
  function mechanicsTick(dt) {
    if (!icicleScannedOnce) { icicleScannedOnce = true; scanIcicles(); }
    // ── Brittle Ice: cracks underfoot — age 5 → 10 → 15, then shatters ──
    var fx = Math.floor(player.x), fz = Math.floor(player.z);
    var belowY = Math.floor(player.y) - 1;
    var below = Store.getCell(fx, belowY, fz);
    if (below && below.id === 'minecraft:brittle_ice' && !player.flying) {
      brittleStand += dt;
      var stage = Math.min(3, Math.floor(brittleStand));   // 1s per crack stage
      if (stage >= 3) {
        spawnBreakParticles(fx, belowY, fz, below.id);
        SoundBank.play('break', { material: 'glass' });
        Store.setBlock(fx, belowY, fz, null);
        brittleStand = 0;
      } else if (stage >= 1) {
        var want = stage === 1 ? 5 : (stage === 2 ? 10 : 15);
        var cur = +(below.states && below.states.age) || 0;
        if (cur !== want) {
          Store.setBlock(fx, belowY, fz, below.id, Object.assign({}, below.states, { age: want }));
          SoundBank.play('place', { material: 'glass' }); // dry crack sound reuse
        }
      }
    } else {
      brittleStand = 0;
    }
    // ── Icicles: support gone → drop & damage anyone standing in the column ──
    for (var i = icicleTrack.length - 1; i >= 0; i--) {
      var t = icicleTrack[i];
      var cell = Store.getCell(t[0], t[1], t[2]);
      if (!cell || cell.id !== 'minecraft:icicle') { icicleTrack.splice(i, 1); continue; }
      var st = cell.states || {};
      if (!st.hanging) continue;
      if (!Store.isSolid(t[0], t[1] + 1, t[2])) {
        // the icicle lost its support — it falls straight down
        var under = Store.getCell(t[0], t[1], t[2]);
        Store.setBlock(t[0], t[1], t[2], null);
        spawnBreakParticles(t[0], t[1], t[2], 'minecraft:icicle');
        SoundBank.play('break', { material: 'glass' });
        if (Math.floor(player.x) === t[0] && Math.floor(player.z) === t[2] && player.y <= t[1] + 1) {
          damagePlayer(4, 'a falling icicle');
        }
        icicleTrack.splice(i, 1);
      }
    }
    // ── Icicle growth — Deep Freeze worlds very slowly grow longer ──
    icicleGrowT += dt;
    if (icicleGrowT >= 4) { icicleGrowT = 0; growSomeIcicle(); }
    // ── keep the tracked list fresh (creative edits, explosions, pistons...) ──
    icicleScanT += dt;
    if (icicleScanT >= 8) { icicleScanT = 0; scanIcicles(); }
  }

  function survivalTick(dt) {
    if (difficulty !== 'survival' || !active) return;
    mechanicsTick(dt);
    // slow natural hunger trickle — 1 point per 75s of being here
    hungerTrickle += dt;
    if (hungerTrickle >= 75) { hungerTrickle = 0; if (hunger > 0) { hunger -= 1; saveVitalsAndRender(); } }
    // regen when well-fed
    if (hunger >= 18 && hp < 20) {
      regenTimer += dt;
      if (regenTimer >= 3.5) { regenTimer = 0; hp = Math.min(20, hp + 1); saveVitalsAndRender(); }
    } else regenTimer = 0;
    // starving — floor at 1 HP so it's weakness, never a cheap death
    if (hunger === 0) {
      starvingTimer += dt;
      if (starvingTimer >= 5) { starvingTimer = 0; if (hp > 1) { hp -= 1; saveVitalsAndRender(); } if ((performance.now() / 5000 | 0) % 3 === 0) UI.toast('Starving! Eat something.'); }
    } else starvingTimer = 0;
    // progressive mining while holding break
    if (mineHeld) {
      var hit = raycastFromCamera(REACH);
      if (hit && !UNBREAKABLE[hit.cell.id]) {
        var k = hit.pos[0] + ',' + hit.pos[1] + ',' + hit.pos[2];
        if (k !== mineKey) { mineKey = k; mineProgress = 0; }
        mineProgress += dt / hardnessOf(hit.cell.id);
        updateBreakRing(mineProgress);
        if (mineProgress >= 1) {
          breakBlockAt(hit);
          mineKey = null; mineProgress = 0; updateBreakRing(0);
        }
      } else {
        if (hit && Date.now() - mineToastAt > 2500) { mineToastAt = Date.now(); UI.toast('Bedrock is unbreakable'); }
        mineKey = null; mineProgress = 0; updateBreakRing(0);
      }
    }
  }

  // ── play-mode prefs (settings → Play mode section) ──
  function readPlayPrefs() {
    var o = { fov: 72, sens: 0.0023, xhair: 'cross', clouds: true, particles: true, touch: 1.1 };
    try { var f = +(localStorage.getItem('ss-play-fov') || 72); o.fov = clampN(isFinite(f) ? f : 72, 55, 95); } catch (e) { /* keep default */ }
    try { var s = +(localStorage.getItem('ss-play-sens') || 12); o.sens = clampN(isFinite(s) ? s : 12, 5, 35) * 0.0002; } catch (e) { /* keep default */ }
    try { o.xhair = localStorage.getItem('ss-play-xhair') || 'cross'; } catch (e) { /* default */ }
    try { o.clouds = localStorage.getItem('ss-play-clouds') !== '0'; } catch (e) { /* default */ }
    try { o.particles = localStorage.getItem('ss-play-particles') !== '0'; } catch (e) { /* default */ }
    try { var t = +(localStorage.getItem('ss-play-touch') || 110); o.touch = clampN(isFinite(t) ? t : 110, 80, 140) / 100; } catch (e) { /* default */ }
    return o;
  }
  function applyPlayPrefs() {
    playPrefs = readPlayPrefs();
    playerSens = playPrefs.sens;
    particlesOn = playPrefs.particles;
    var cam = ensurePlayCamera();
    cam.fov = playPrefs.fov;
    cam.updateProjectionMatrix();
    var ch = document.getElementById('crosshair');
    if (ch) {
      ch.classList.toggle('x-dot', playPrefs.xhair === 'dot');
      ch.classList.toggle('x-plus', playPrefs.xhair === 'plus');
    }
    if (cloudGroup) cloudGroup.visible = playPrefs.clouds;
    var tz = document.getElementById('touch-zone');
    if (tz) tz.style.setProperty('--touch-scale', String(playPrefs.touch));
  }
  function bindPlaySettings() {
    var o = readPlayPrefs();
    var fov = document.getElementById('opt-fov');
    if (fov) {
      fov.value = String(Math.round(o.fov));
      fov.addEventListener('input', function () { localStorage.setItem('ss-play-fov', String(Math.round(+fov.value))); applyPlayPrefs(); });
    }
    var sens = document.getElementById('opt-sens');
    if (sens) {
      sens.value = String(Math.round(o.sens / 0.0002));
      sens.addEventListener('input', function () { localStorage.setItem('ss-play-sens', String(Math.round(+sens.value))); applyPlayPrefs(); });
    }
    var xh = document.getElementById('opt-xhair');
    if (xh) {
      var label = { dot: 'Dot', cross: 'Cross', plus: 'Plus' };
      xh.textContent = label[o.xhair] || 'Cross';
      xh.addEventListener('click', function () {
        var cur = (readPlayPrefs().xhair) || 'cross';
        var next = cur === 'dot' ? 'cross' : (cur === 'cross' ? 'plus' : 'dot');
        localStorage.setItem('ss-play-xhair', next);
        xh.textContent = label[next];
        SoundBank.play('click');
        applyPlayPrefs();
      });
    }
    var clouds = document.getElementById('opt-clouds');
    if (clouds) {
      clouds.checked = o.clouds;
      clouds.addEventListener('change', function () { localStorage.setItem('ss-play-clouds', clouds.checked ? '1' : '0'); applyPlayPrefs(); });
    }
    var parts = document.getElementById('opt-particles');
    if (parts) {
      parts.checked = o.particles;
      parts.addEventListener('change', function () { localStorage.setItem('ss-play-particles', parts.checked ? '1' : '0'); applyPlayPrefs(); });
    }
    var touch = document.getElementById('opt-touch');
    if (touch) {
      touch.value = String(Math.round(o.touch * 100));
      touch.addEventListener('input', function () { localStorage.setItem('ss-play-touch', String(Math.round(+touch.value))); applyPlayPrefs(); });
    }
  }

  // ── clipboard region ops (builder tools, B/H/J/X/T/.) ──
  function regionOfAnchor() {
    if (!anchorCell) { UI.toast('Set an anchor first (Q)'); return null; }
    var b = targetPosOrNull();
    if (!b) { UI.toast('Aim at the far corner of the region'); return null; }
    return { a: anchorCell, b: b, region: anchorRegion(anchorCell, b) };
  }
  function doCopyRegion() {
    var r = regionOfAnchor();
    if (!r) return;
    var min = r.region.min, max = r.region.max;
    var cells = [];
    for (var x = min[0]; x <= max[0]; x++)
      for (var y = min[1]; y <= max[1]; y++)
        for (var z = min[2]; z <= max[2]; z++) {
          var c = Store.getCell(x, y, z);
          if (!c) continue;
          cells.push({ dx: x - min[0], dy: y - min[1], dz: z - min[2], id: c.id, states: Object.assign({}, c.states), water: !!c.water });
        }
    if (!cells.length) { UI.toast('Nothing to copy in that region'); return; }
    clipboard = { cells: cells, rot: clipboard ? clipboard.rot : 0, mirror: clipboard ? clipboard.mirror : false };
    saveClipboard();
    UI.toast('Copied ' + cells.length + ' blocks');
    SoundBank.play('click');
  }
  function doCutRegion() {
    var r = regionOfAnchor();
    if (!r) return;
    var n = Store.regionCells(r.region).length;
    doCopyRegion();
    if (!clipboard) return;
    Store.deleteInRegion(r.region);
    rebuildAllChunks();
    UI.toast('Cut ' + n + ' blocks');
  }
  function doEraseRegion() {
    var r = regionOfAnchor();
    if (!r) return;
    var n = Store.regionCells(r.region).length;
    Store.deleteInRegion(r.region);
    rebuildAllChunks();
    SoundBank.play('break');
    UI.toast('Erased ' + n + ' blocks');
  }
  function rotateClipCell(dx, dz, rot) {
    var x = dx, z = dz;
    for (var i = 0; i < (rot & 3); i++) { var t = x; x = z; z = -t; }
    return { x: x, z: z };
  }
  function doPasteRegion() {
    if (!clipboard || !clipboard.cells || !clipboard.cells.length) { UI.toast('Clipboard is empty — copy a region first (B)'); return; }
    var base = targetPosOrNull() || anchorCell;
    if (!base) { UI.toast('Aim at a block (or set an anchor) to paste'); return; }
    var cells = [];
    var minx = Infinity, miny = Infinity, minz = Infinity;
    for (var i = 0; i < clipboard.cells.length; i++) {
      var c = clipboard.cells[i];
      var p = rotateClipCell(c.dx, c.dz, clipboard.rot || 0);
      var nx = p.x, nz = p.z;
      if (clipboard.mirror) nx = -nx;
      var cell = { x: nx, y: c.dy, z: nz, id: c.id, states: Object.assign({}, c.states), water: !!c.water };
      cells.push(cell);
      if (cell.x < minx) minx = cell.x;
      if (cell.y < miny) miny = cell.y;
      if (cell.z < minz) minz = cell.z;
    }
    for (var j = 0; j < cells.length; j++) {
      cells[j].x = cells[j].x - minx + base[0];
      cells[j].y = cells[j].y - miny + base[1];
      cells[j].z = cells[j].z - minz + base[2];
    }
    Store.applyCells(cells, 'Paste ' + cells.length + ' blocks');
    rebuildAllChunks();
    if (difficulty === 'survival') spendHunger(2);
    UI.toast('Pasted ' + cells.length + ' blocks' + ((clipboard.rot || 0) ? ' (rot ' + (clipboard.rot * 90) + '°)' : '') + (clipboard.mirror ? ' (mirrored)' : ''));
    SoundBank.play('place');
  }
  function cyclePasteRotation() {
    if (!clipboard) { UI.toast('Clipboard is empty — copy a region first (B)'); return; }
    clipboard.rot = ((clipboard.rot || 0) + 1) & 3;
    saveClipboard();
    var badge = document.getElementById('paste-rot-badge');
    if (badge) badge.textContent = (clipboard.rot * 90) + '°';
    UI.toast('Paste rotation: ' + (clipboard.rot * 90) + '°');
    SoundBank.play('click');
  }
  function togglePasteMirror() {
    if (!clipboard) { UI.toast('Clipboard is empty — copy a region first (B)'); return; }
    clipboard.mirror = !clipboard.mirror;
    saveClipboard();
    var btn = document.getElementById('pt-mirror');
    if (btn) btn.classList.toggle('active', clipboard.mirror);
    UI.toast(clipboard.mirror ? 'Paste mirrored' : 'Paste mirror off');
    SoundBank.play('click');
  }

  // ───────────────────────── builder tools (one-shot: anchor A → crosshair B) ─────────────────────────
  function targetPosOrNull() {
    var hit = raycastFromCamera(REACH);
    return hit ? hit.pos : null;
  }
  function anchorRegion(a, b) {
    return {
      min: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])],
      max: [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])]
    };
  }
  function clearAnchor() { anchorCell = null; updateAnchorUI(); }
  function updateAnchorUI() {
    var chip = document.getElementById('anchor-chip');
    if (chip) {
      if (anchorCell) {
        chip.textContent = 'Anchor ' + anchorCell[0] + ' / ' + anchorCell[1] + ' / ' + anchorCell[2] + ' — pick a tool';
        chip.classList.add('show');
      } else {
        chip.classList.remove('show');
      }
    }
    var btn = document.getElementById('pt-anchor');
    if (btn) btn.classList.toggle('active', !!anchorCell);
  }
  function toggleAnchor() {
    if (anchorCell) { clearAnchor(); UI.toast('Anchor cleared'); SoundBank.play('click'); return; }
    var p = targetPosOrNull();
    if (!p) { UI.toast('Aim at a block to set the anchor'); return; }
    anchorCell = p.slice();
    UI.toast('Anchor set — aim at the far corner, then pick a tool');
    SoundBank.play('click');
    updateAnchorUI();
  }
  function selectedBlockSpec() {
    var id = (window.Editor && Editor.selectedBlock) || 'minecraft:oak_planks';
    var states = {};
    try { states = Object.assign({}, (window.Editor && Editor.selectedStates) || {}); } catch (e) { states = {}; }
    return { id: id, states: states };
  }
  function requireAnchorAndTarget() {
    if (!anchorCell) { UI.toast('Set an anchor first (Q or the pin button)'); return null; }
    var b = targetPosOrNull();
    if (!b) { UI.toast('Aim at the far corner of the region'); return null; }
    return { a: anchorCell, b: b, region: anchorRegion(anchorCell, b) };
  }
  function afterRegionEdit(msg) {
    rebuildAllChunks();
    UI.toast(msg);
    SoundBank.play('place', { material: SoundBank.materialOf(selectedBlockSpec().id) });
  }
  function doFillBlock() {
    var r = requireAnchorAndTarget(); if (!r) return;
    var s = selectedBlockSpec();
    Store.fillRegion(r.region.min[0], r.region.min[1], r.region.min[2],
                     r.region.max[0], r.region.max[1], r.region.max[2], s.id, s.states, 'fill');
    var v = (r.region.max[0] - r.region.min[0] + 1) + '×' + (r.region.max[1] - r.region.min[1] + 1) + '×' + (r.region.max[2] - r.region.min[2] + 1);
    afterRegionEdit('Filled ' + v);
  }
  function doLineBlock() {
    var r = requireAnchorAndTarget(); if (!r) return;
    var s = selectedBlockSpec();
    Store.lineRegion(r.a[0], r.a[1], r.a[2], r.b[0], r.b[1], r.b[2], s.id, s.states);
    afterRegionEdit('Line drawn');
  }
  function doSphereBlock() {
    var r = requireAnchorAndTarget(); if (!r) return;
    var s = selectedBlockSpec();
    Store.sphereRegion(r.region.min[0], r.region.min[1], r.region.min[2],
                       r.region.max[0], r.region.max[1], r.region.max[2], s.id, s.states, true);
    afterRegionEdit('Sphere created');
  }
  function doReplaceBlock() {
    var r = requireAnchorAndTarget(); if (!r) return;
    var src = Store.getCell(r.a[0], r.a[1], r.a[2]);
    if (!src || src.id === 'minecraft:air' || LIQUID[src.id]) { UI.toast('Anchor a solid block to replace its type'); return; }
    var s = selectedBlockSpec();
    var n = Store.replaceBlocks(src.id, s.id, s.states, r.region);
    afterRegionEdit('Replaced ' + n + ' × ' + src.id.replace(/^minecraft:/, ''));
  }
  function doEyedropper() {
    var p = targetPosOrNull();
    if (!p) { UI.toast('Aim at a block to pick it'); return; }
    var c = Store.getCell(p[0], p[1], p[2]);
    if (!c) return;
    if (window.UI && window.UI.selectBlock) window.UI.selectBlock(c.id, true);
    if (window.Editor && window.Editor.setSelectedBlock) window.Editor.setSelectedBlock(c.id, Object.assign({}, c.states));
    pickedBlockId = c.id;
    var nameEl = document.getElementById('play-block-name');
    if (nameEl) nameEl.textContent = blockLabel(c.id);
    renderHotbar();
    UI.toast('Picked ' + blockLabel(c.id));
    SoundBank.play('click');
  }
  // anchor preview box (yellow, drawn through the world)
  function ensureAnchorHelper() {
    if (anchorHelper) return anchorHelper;
    var verts = new Float32Array([
      0,0,0, 1,0,0,  1,0,0, 1,0,1,  1,0,1, 0,0,1,  0,0,1, 0,0,0,
      0,1,0, 1,1,0,  1,1,0, 1,1,1,  1,1,1, 0,1,1,  0,1,1, 0,1,0,
      0,0,0, 0,1,0,  1,0,0, 1,1,0,  1,0,1, 1,1,1,  0,0,1, 0,1,1
    ]);
    var g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(verts, 3));
    anchorHelper = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0xffd75e, depthTest: false, transparent: true, opacity: 0.95, fog: false }));
    anchorHelper.renderOrder = 998;
    anchorHelper.visible = false;
    if (scene) scene.add(anchorHelper);
    return anchorHelper;
  }
  function updateAnchorPreview() {
    if (!scene) return;
    var helper = ensureAnchorHelper();
    var b = targetPosOrNull();
    if (!anchorCell || !b) { helper.visible = false; return; }
    var r = anchorRegion(anchorCell, b);
    helper.position.set(r.min[0], r.min[1], r.min[2]);
    helper.scale.set(r.max[0] - r.min[0] + 1, r.max[1] - r.min[1] + 1, r.max[2] - r.min[2] + 1);
    helper.visible = true;
  }

    // ───────────────────────── pause menu & dialogs ─────────────────────────
  function closeDialogEl(id) {
    var el = document.getElementById(id);
    if (el) el.classList.add('hidden');
    var anyVisible = document.querySelectorAll('.dialog:not(.hidden)').length > 0;
    if (!anyVisible) document.getElementById('overlay').classList.add('hidden');
  }

  function openNewWorldDialog() {
    var current = document.querySelectorAll('.nw-card.selected');
    if (!current.length) {
      var terrain = document.querySelector('.nw-card[data-kind="terrain"]');
      if (terrain) terrain.classList.add('selected');
    }
    pendingWorldKind = 'terrain';
    var seedEl = document.getElementById('nw-seed');
    if (seedEl && !seedEl.value) seedEl.value = String((Math.random() * 4294967295) >>> 0);
    var structCard = document.querySelector('.nw-card[data-kind="structure"]');
    if (structCard) structCard.classList.toggle('disabled', Store.cellCount() === 0);
    UI.openDialog('dialog-newworld');
  }

  function openPauseMenu() {
    var el = document.getElementById('dialog-pause');
    if (!el) return;
    if (el.classList.contains('hidden')) togglePauseMenu();
  }

  function togglePauseMenu() {
    var el = document.getElementById('dialog-pause');
    if (!el) return;
    if (el.classList.contains('hidden')) {
      if (document.pointerLockElement && document.exitPointerLock) document.exitPointerLock();
      // fill world info
      var info = document.getElementById('pause-world-info');
      if (info) {
        info.textContent = (worldName || 'Structure') + ' · ' + Store.size.x + '×' + Store.size.y + '×' + Store.size.z +
          ' · ' + Store.cellCount().toLocaleString() + ' blocks' + (worldKind === 'terrain' ? ' · seed ' + worldSeed : '');
      }
      var cycleBtn = document.getElementById('btn-toggle-cycle');
      if (cycleBtn) cycleBtn.textContent = cycleSpeed > 0 ? '⏸ Pause day/night' : '▶ Resume day/night';
      var rainBtn = document.getElementById('btn-toggle-rain');
      if (rainBtn) rainBtn.textContent = rainOn ? '☂ Stop rain' : '☂ Make it rain';
      UI.openDialog('dialog-pause');
    } else {
      UI.closeDialogs();
    }
  }

  function closePauseMenu() {
    closeDialogEl('dialog-pause');
  }

  function savePlayWorld() {
    try {
      var idx = {};
      try { idx = JSON.parse(localStorage.getItem('ss-saves') || '{}'); } catch (e) { idx = {}; }
      idx['Play world'] = { updated: Date.now(), json: Store.serialize() };
      localStorage.setItem('ss-saves', JSON.stringify(idx));
      UI.toast('World saved as “Play world”');
    } catch (e) {
      UI.toast('Save failed: ' + e.message, true);
    }
  }

  function bindUI() {
    function on(id, fn) { var el = document.getElementById(id); if (el) el.addEventListener('click', fn); }

    on('mode-build', function () { exitPlay(); });
    on('mode-play', function () { enterPlay(); });

    // builder tools strip
    function bindPt(id, fn) {
      var el = document.getElementById(id);
      if (!el) return;
      // keep pointer-lock mouse clicks from being needed to focus/activate the button
      el.addEventListener('mousedown', function (e) { e.preventDefault(); e.stopPropagation(); });
      el.addEventListener('click', function (e) {
        e.preventDefault();
        if (!active) return;
        fn();
        el.blur();
      });
    }
    bindPt('pt-toggle', function () { var t = document.getElementById('play-tools'); if (t) t.classList.toggle('collapsed'); });
    bindPt('pt-anchor', toggleAnchor);
    bindPt('pt-fill', doFillBlock);
    bindPt('pt-line', doLineBlock);
    bindPt('pt-sphere', doSphereBlock);
    bindPt('pt-replace', doReplaceBlock);
    bindPt('pt-dropper', doEyedropper);
    bindPt('pt-undo', function () { Store.undo(); rebuildAllChunks(); });
    bindPt('pt-redo', function () { Store.redo(); rebuildAllChunks(); });

    // pause menu buttons
    on('btn-resume', function () {
      UI.closeDialogs();
      if (canvasEl && canvasEl.requestPointerLock && !isTouchDevice()) {
        try { canvasEl.requestPointerLock(); } catch (e) { /* headless / denied */ }
      }
    });
    on('btn-save-world', function () { savePlayWorld(); });
    on('btn-export-world', function () { UI.closeDialogs(); UI.openDialog('dialog-export'); });
    on('btn-new-world', function () { UI.closeDialogs(); openNewWorldDialog(); });
    on('btn-toggle-cycle', function () {
      cycleSpeed = cycleSpeed > 0 ? 0 : 1;
      var b = document.getElementById('btn-toggle-cycle');
      if (b) b.textContent = cycleSpeed > 0 ? '⏸ Pause day/night' : '▶ Resume day/night';
    });
    on('btn-toggle-rain', function () {
      rainOn = !rainOn;
      var b = document.getElementById('btn-toggle-rain');
      if (b) b.textContent = rainOn ? '☂ Stop rain' : '☂ Make it rain';
    });
    on('btn-exit-play', function () { exitPlay(); });

    // new world dialog
    var cards = document.querySelectorAll('.nw-card');
    cards.forEach(function (card) {
      card.addEventListener('click', function () {
        if (card.classList.contains('disabled')) return;
        document.querySelectorAll('.nw-card').forEach(function (c) { c.classList.remove('selected'); });
        card.classList.add('selected');
        pendingWorldKind = card.getAttribute('data-kind') || 'terrain';
      });
    });
    on('btn-dice-seed', diceSeed);
    on('btn-start-world', function () {
      var kind = pendingWorldKind;
      UI.closeDialogs();
      if (kind === 'structure') {
        worldKind = 'structure';
        worldName = 'Structure';
        updateWorldChip();
        UI.toast('Playing your current build — edit freely, then export');
        SoundBank.play('world');
        return;
      }
      needsNewWorldDialog = false;
      generateWorld(kind);
      var chip = document.getElementById('play-mode-chip');
      if (chip) chip.classList.add('hidden');
    });
    on('btn-cancel-newworld', function () {
      UI.closeDialogs();
      // stayed in play mode on the previous world — that's fine
    });

    on('play-pause-btn', function () { togglePauseMenu(); });
    on('btn-toggle-mode', function () { toggleDifficulty(); });
    on('btn-open-bag', function () { openBag(); });
    on('pt-copy', function () { doCopyRegion(); });
    on('pt-cut', function () { doCutRegion(); });
    on('pt-paste', function () { doPasteRegion(); });
    on('pt-erase', function () { doEraseRegion(); });
    on('pt-rot', function () { cyclePasteRotation(); });
    on('pt-mirror', function () { togglePasteMirror(); });

  }

  // ───────────────────────── difficulty, mode button, survival bag ─────────────────────────
  function loadDifficulty() {
    try { difficulty = localStorage.getItem('ss-play-difficulty') === 'survival' ? 'survival' : 'creative'; }
    catch (e) { difficulty = 'creative'; }
  }
  function updateModeBtn() {
    var btn = document.getElementById('btn-toggle-mode');
    if (btn) btn.textContent = difficulty === 'survival' ? '❤ Mode: Survival' : '🎮 Mode: Creative';
  }
  function toggleDifficulty() {
    difficulty = difficulty === 'survival' ? 'creative' : 'survival';
    try { localStorage.setItem('ss-play-difficulty', difficulty); } catch (e) { /* ok */ }
    if (difficulty === 'survival') { hp = 20; hunger = 20; saveVitals(); }
    mineHeld = false;
    updateBreakRing(0);
    renderVitals();
    updateModeBtn();
    UI.toast(difficulty === 'survival'
      ? 'Survival — hold left-click to mine, drops land in your bag (I). Eat pumpkins!'
      : 'Creative — infinite blocks, instant mining');
    SoundBank.play('click');
  }
  function openBag() { renderBag(); UI.openDialog('dialog-bag'); }
  function renderBag() {
    var grid = document.getElementById('bag-grid');
    if (!grid) return;
    grid.innerHTML = '';
    var ids = Object.keys(bag);
    if (!ids.length) {
      grid.innerHTML = '<div class="bag-empty">Empty — go mine something. (Creative mode has infinite blocks.)</div>';
      return;
    }
    ids.sort(function (a, b) { return (bag[b] - bag[a]) || String(a).localeCompare(String(b)); });
    ids.forEach(function (id) {
      var t = document.createElement('button');
      t.className = 'bag-tile';
      t.title = id + ' — click to put on the hotbar';
      var cv = document.createElement('canvas');
      cv.width = 36; cv.height = 36;
      drawBlockIcon(cv, id);
      var nm = document.createElement('span');
      nm.className = 'bag-name';
      nm.textContent = blockLabel(id);
      var ct = document.createElement('span');
      ct.className = 'bag-count';
      ct.textContent = '×' + bag[id];
      t.appendChild(cv); t.appendChild(nm); t.appendChild(ct);
      if (FOODS[id]) {
        var eat = document.createElement('span');
        eat.className = 'bag-eat';
        eat.textContent = 'Eat +' + FOODS[id];
        eat.addEventListener('click', function (ev) { ev.stopPropagation(); eatFood(id); });
        t.appendChild(eat);
      }
      t.addEventListener('click', function () { selectBagItem(id); });
      grid.appendChild(t);
    });
  }
  function selectBagItem(id) {
    if (window.UI && UI.selectBlock) UI.selectBlock(id, true);
    pickedBlockId = id;
    renderHotbar();
    var nameEl = document.getElementById('play-block-name');
    if (nameEl) nameEl.textContent = blockLabel(id);
    UI.closeDialogs();
    SoundBank.play('click');
  }
  function eatFood(id) {
    if (!FOODS[id]) return;
    if (bagTake(id, 1)) {
      addHunger(FOODS[id]);
      SoundBank.play('eat');
      UI.toast('Yum — +' + FOODS[id] + ' hunger');
      renderBag();
    }
  }

  // ───────────────────────── per-frame update ─────────────────────────
  function frame() {
    if (!active) return;
    var nowMs = performance.now();
    var dt = Math.min(0.05, (nowMs - (frame._last || nowMs)) / 1000 || 0.016);
    frame._last = nowMs;

    if (breakHeld) {
      breakTimer -= dt;
      if (breakTimer <= 0) { doBreak(); breakTimer = 0.24; }
    }

    var prevY = player.y;
    physics(dt);
    if (difficulty === 'survival') {
      if (player.vy < -0.5 && !player.inWater && !player.flying) {
        if (fallPeakY === null) fallPeakY = Math.max(prevY, player.y);
        else fallPeakY = Math.max(fallPeakY, prevY, player.y);
      } else if (fallPeakY !== null && player.vy >= -0.5) {
        var fallDist = fallPeakY - player.y;
        if (fallDist >= 4 && !player.inWater && !player.flying) {
          damagePlayer(Math.max(1, Math.floor((fallDist - 3) * 1.5)), 'a long fall');
        }
        fallPeakY = null;
      }
      if (player.inWater && !inWaterPrev) SoundBank.play('splash');
      inWaterPrev = !!player.inWater;
      if (player.inWater && headInWater()) {
        breathTimer += dt;
        if (breathTimer > 9) {
          drownTimer += dt;
          if (drownTimer >= 1.5) { drownTimer = 0; damagePlayer(1, 'drowning'); }
        }
      } else { breathTimer = 0; drownTimer = 0; }
    } else {
      fallPeakY = null; inWaterPrev = !!player.inWater;
    }
    survivalTick(dt);
    applySky(dt);
    updateParticles(dt);
    updateTargetBox();
    updateAnchorPreview();
    pollHotbarSync();

    var coords = document.getElementById('play-coords');
    if (coords) {
      coords.textContent = Math.floor(player.x) + ' / ' + Math.floor(player.y) + ' / ' + Math.floor(player.z);
    }
  }

  // ───────────────────────── exports ─────────────────────────
  window.PlayMode = {
    isActive: isActive,
    activeCamera: activeCamera,
    applyPlayPrefs: applyPlayPrefs,
    renderVitals: renderVitals,
    frame: frame,
    enterPlay: enterPlay,
    exitPlay: exitPlay,
    rebuildMeshes: rebuildAllChunks,
    bindUI: bindUI,
    get playerPos() { return { x: player.x, y: player.y, z: player.z }; },
    get playerState() { return { x: player.x, y: player.y, z: player.z, pitch: player.pitch, yaw: player.yaw, flying: player.flying, onGround: player.onGround }; }
  };

  // bind once the DOM is ready (script order guarantees DOMContentLoaded semantics with defer-less include)
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindUI);
  } else {
    bindUI();
  }
})(typeof window !== 'undefined' ? window : globalThis);
