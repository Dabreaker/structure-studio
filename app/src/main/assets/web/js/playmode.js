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
    var x = hit.pos[0], y = hit.pos[1], z = hit.pos[2];
    spawnBreakParticles(x, y, z, hit.cell.id);
    Store.setBlock(x, y, z, null);
    SoundBank.play('break', { material: SoundBank.materialOf(hit.cell.id) });
    rebuildSomeChunks([x + ',' + y + ',' + z]);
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
  window.addEventListener('blur', function () { keys = {}; breakHeld = false; });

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
      if (e.button === 0) doBreak();
      else if (e.button === 2) doPlace();
    });
    canvasEl.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    document.addEventListener('pointerlockchange', function () {
      pointerLocked = document.pointerLockElement === canvasEl;
      if (pointerLocked) lockEngagedAt = Date.now();
      var hint = document.getElementById('play-hint');
      if (hint) hint.classList.toggle('hidden', pointerLocked || isTouchDevice());
      // Esc (browser-reserved) releases pointer lock: surface the pause menu so the mouse is free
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
    bindHoldButton('btn-play-break', function () { doBreak(); }, true);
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
    var chip = document.getElementById('play-mode-chip');
    if (chip) chip.classList.add('hidden');

    rebuildAllChunks();
    updateWorldChip();
    UI.toast(kind === 'terrain' ? 'World created — seed ' + seed : 'Superflat world created');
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

    physics(dt);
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
