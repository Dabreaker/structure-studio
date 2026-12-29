/* Structure Studio — boot, 3D scene, camera, tools, import/export glue. */
(function () {
  'use strict';

  var Editor = {
    tool: 'place',
    selectedBlock: 'minecraft:oak_planks',
    selectedStates: {},
    fillMode: 'fill',
    sphereFilled: true,
    selection: null,          // {min:[x,y,z], max:[x,y,z]}
    anchor: null,             // first corner for drag ops
    size: { x: 32, y: 32, z: 32 }
  };
  window.Editor = Editor;

  var catalog = [], catalogById = {}, atlasMeta = null, atlasTexture = null;
  var scene, camera, orthoCamera, renderer, canvasEl, skyDome = null;
  var meshes = { opaque: null, cutout: null, translucent: null };
  var gridHelper = null, frameLines = null;
  var ghostBox = null, ghostFill = null, anchorBox = null, selectionBox = null, selectionFill = null;
  var hoverPos = null, hoverNormal = null;
  var aoEnabled = true, gridEnabled = true, brightness = 1.0, ghostOpacity = 0.35;
  var useOrtho = false;
  var rebuildQueued = false;

  // ══════════ camera rig ══════════
  var cam = { theta: Math.PI * 0.25, phi: 1.05, radius: 34, target: new THREE.Vector3(16, 12, 16), tTheta: null, tPhi: null, tRadius: null, tTarget: null };
  function activeCamera() { return (window.PlayMode && PlayMode.activeCamera()) || (useOrtho ? orthoCamera : camera); }

  function applyCamera() {
    var t = cam.target;
    var sinPhi = Math.sin(cam.phi), cosPhi = Math.cos(cam.phi);
    var x = t.x + cam.radius * sinPhi * Math.sin(cam.theta);
    var y = t.y + cam.radius * cosPhi;
    var z = t.z + cam.radius * sinPhi * Math.cos(cam.theta);
    camera.position.set(x, y, z);
    camera.lookAt(t);
    camera.updateProjectionMatrix();
    orthoCamera.position.copy(camera.position);
    orthoCamera.lookAt(t);
    var d = cam.radius * 0.9;
    var aspect = canvasEl.clientWidth / Math.max(1, canvasEl.clientHeight);
    orthoCamera.left = -d * aspect; orthoCamera.right = d * aspect;
    orthoCamera.top = d; orthoCamera.bottom = -d;
    orthoCamera.updateProjectionMatrix();
  }

  // ══════════ boot ══════════
  // fetch() over file:// can be refused by the WebView even when the file exists;
  // AndroidBridge reads the same bundled asset synchronously instead.
  function bridgeText(url) {
    try {
      if (window.AndroidBridge && typeof window.AndroidBridge.readAssetText === 'function') {
        return window.AndroidBridge.readAssetText(url) || null;
      }
    } catch (e) { console.warn('bridge readAssetText failed', e); }
    return null;
  }
  function bridgeB64(url) {
    try {
      if (window.AndroidBridge && typeof window.AndroidBridge.readAssetB64 === 'function') {
        return window.AndroidBridge.readAssetB64(url) || null;
      }
    } catch (e) { console.warn('bridge readAssetB64 failed', e); }
    return null;
  }
  function loadJSON(url) {
    return fetch(url).then(function (r) {
      if (!r.ok) throw new Error('fetch failed: ' + url);
      return r.json();
    }).catch(function (err) {
      var txt = bridgeText(url);
      if (txt !== null) {
        try { return JSON.parse(txt); } catch (parseErr) { console.error('bridge JSON parse failed for ' + url, parseErr); }
      }
      throw err;
    });
  }
  function loadImage(url) {
    return new Promise(function (res, rej) {
      var img = new Image();
      img.onload = function () { res(img); };
      img.onerror = function () {
        var b64 = bridgeB64(url);
        if (b64) {
          var img2 = new Image();
          img2.onload = function () { res(img2); };
          img2.onerror = function () { rej(new Error('image load failed via bridge: ' + url)); };
          img2.src = 'data:image/png;base64,' + b64;
          return;
        }
        rej(new Error('image load failed: ' + url));
      };
      img.src = url;
    });
  }

  Promise.all([
    loadJSON('mc/catalog.json'),
    loadJSON('mc/atlas.json'),
    loadJSON('mc/manifest.json').catch(function () { return null; }),
    loadImage('mc/atlas.png')
  ]).then(function (parts) {
    catalog = parts[0];
    atlasMeta = parts[1];
    var manifest = parts[2];
    var atlasImg = parts[3];
    if (manifest && manifest.paletteVersion) Store.setPaletteVersion(manifest.paletteVersion);
    catalog.forEach(function (b) { catalogById[b.id] = b; });

    atlasTexture = new THREE.CanvasTexture(atlasImg);
    // The mesher computes UVs with v=0 at the TOP row of the atlas image (same convention
    // as the 2D canvas painter), so disable the default vertical flip on upload.
    atlasTexture.flipY = false;
    // Nearest everywhere, no mipmaps: the atlas is mostly transparent padding, so any
    // minified sampling would average toward transparent black and render the world black.
    atlasTexture.magFilter = THREE.NearestFilter;
    atlasTexture.minFilter = THREE.NearestFilter;
    atlasTexture.generateMipmaps = false;
    atlasTexture.wrapS = atlasTexture.wrapT = THREE.ClampToEdgeWrapping;

    initThree();
    UI.initPalette(catalog, atlasMeta, atlasImg);
    var initial = catalogById['minecraft:oak_planks'] ? 'minecraft:oak_planks' : catalog[0].id;
    UI.selectBlock(initial, true);
    rebuildMeshes();
    bindUI();
    bindPointer();
    bindKeys();
    autosaveRestore();
    loop();
  }).catch(function (err) {
    console.error(err);
    var grid = document.getElementById('palette-grid');
    if (grid) grid.innerHTML = '<div class="palette-error" style="grid-column:1/-1;color:#ff9d94;padding:24px;text-align:center">Failed to load block catalog.<br>' + String(err) + '</div>';
    UI.toast('Asset load failed — check build log', true);
  });

  // ══════════ three.js scene ══════════
  function initThree() {
    canvasEl = document.getElementById('gl');
    renderer = new THREE.WebGLRenderer({ canvas: canvasEl, antialias: true, alpha: false, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setClearColor(0x0b0f0a, 1);

    scene = new THREE.Scene();
    scene.fog = new THREE.Fog(0x0b0f0a, 120, 260);

    camera = new THREE.PerspectiveCamera(50, 1, 0.1, 500);
    orthoCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, -500, 500);

    // sky backdrop: big gradient dome
    var skyGeo = new THREE.SphereGeometry(240, 24, 12);
    var skyMat = new THREE.MeshBasicMaterial({ color: 0x0e1410, side: THREE.BackSide, fog: false });
    skyDome = new THREE.Mesh(skyGeo, skyMat);
    scene.add(skyDome);

    // grid floor
    var gridSize = Math.max(Store.size.x, Store.size.z);
    var gridGeo = new THREE.BufferGeometry();
    var pts = [];
    var s = Store.size;
    for (var i = 0; i <= s.x; i++) { pts.push(i, 0.002, 0, i, 0.002, s.z); }
    for (var j = 0; j <= s.z; j++) { pts.push(0, 0.002, j, s.x, 0.002, j); }
    gridGeo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    var gridMat = new THREE.LineBasicMaterial({ color: 0x2e4026, transparent: true, opacity: 0.9 });
    gridHelper = new THREE.LineSegments(gridGeo, gridMat);
    scene.add(gridHelper);

    // structure frame outline
    frameLines = makeFrameLines(s);
    scene.add(frameLines);

    // ghost & anchors
    ghostBox = makeEdgesBox(0x8ee04a);
    ghostBox.visible = false;
    scene.add(ghostBox);
    ghostFill = makeFillBox(0x8ee04a, 0.16);
    ghostFill.visible = false;
    scene.add(ghostFill);
    anchorBox = makeEdgesBox(0xffd75e);
    anchorBox.visible = false;
    scene.add(anchorBox);
    selectionBox = makeEdgesBox(0xffd75e);
    selectionBox.visible = false;
    scene.add(selectionBox);
    selectionFill = makeFillBox(0xffd75e, 0.08);
    selectionFill.visible = false;
    scene.add(selectionFill);

    resizeCanvas();
    window.addEventListener('resize', resizeCanvas);

    cam.target.set(Store.size.x / 2, Store.size.y * 0.4, Store.size.z / 2);
    applyCamera();
  }

  function makeFrameLines(s) {
    var x = s.x, y = s.y, z = s.z;
    var g = new THREE.BufferGeometry();
    var c = [
      [0,0,0, x,0,0], [x,0,0, x,0,z], [x,0,z, 0,0,z], [0,0,z, 0,0,0],
      [0,y,0, x,y,0], [x,y,0, x,y,z], [x,y,z, 0,y,z], [0,y,z, 0,y,0],
      [0,0,0, 0,y,0], [x,0,0, x,y,0], [x,0,z, x,y,z], [0,0,z, 0,y,z]
    ];
    var pts = [];
    c.forEach(function (l) { pts.push(l[0], l[1], l[2], l[3], l[4], l[5]); });
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    return new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x3d5433, transparent: true, opacity: 0.85 }));
  }

  function makeEdgesBox(color) {
    var g = new THREE.BoxGeometry(1.002, 1.002, 1.002);
    var e = new THREE.EdgesGeometry(g);
    var m = new THREE.LineBasicMaterial({ color: color, linewidth: 2 });
    return new THREE.LineSegments(e, m);
  }
  function makeFillBox(color, opacity) {
    return new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshBasicMaterial({ color: color, transparent: true, opacity: opacity, depthWrite: false }));
  }
  function setBoxToRegion(box, min, max) {
    box.position.set((min[0] + max[0] + 1) / 2, (min[1] + max[1] + 1) / 2, (min[2] + max[2] + 1) / 2);
    box.scale.set(max[0] - min[0] + 1, max[1] - min[1] + 1, max[2] - min[2] + 1);
    box.visible = true;
  }
  function setBoxToCell(box, x, y, z) {
    box.position.set(x + 0.5, y + 0.5, z + 0.5);
    box.scale.set(1, 1, 1);
    box.visible = true;
  }

  function resizeCanvas() {
    var wrap = document.getElementById('viewport-wrap');
    var w = wrap.clientWidth, h = wrap.clientHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / Math.max(1, h);
    camera.updateProjectionMatrix();
    applyCamera();
    sceneDirty = true;
  }

  // ══════════ mesh rebuild ══════════
  var sceneDirty = true;
  function requestRebuild() {
    if (rebuildQueued) return;
    rebuildQueued = true;
    setTimeout(function () { rebuildQueued = false; rebuildMeshes(); }, 30);
  }
  function hiddenLayersMap() {
    var hidden = {};
    Store.layers.forEach(function (l) { if (!l.visible) hidden[l.id] = true; });
    return hidden;
  }
  function rebuildMeshes() {
    if (window.PlayMode && PlayMode.isActive && PlayMode.isActive()) {
      PlayMode.rebuildMeshes();
      sceneDirty = true;
      return;
    }
    var parts = MeshBuilder.build(Store.cells, Store.size, atlasMeta, { ao: aoEnabled, hiddenLayers: hiddenLayersMap() });
    ['opaque', 'cutout', 'translucent'].forEach(function (kind) {
      if (meshes[kind]) { scene.remove(meshes[kind]); meshes[kind].geometry.dispose(); meshes[kind] = null; }
      var geo = parts[kind];
      if (!geo) return;
      var mat;
      if (kind === 'opaque') {
        mat = new THREE.MeshBasicMaterial({ vertexColors: true, map: atlasTexture });
      } else if (kind === 'cutout') {
        mat = new THREE.MeshBasicMaterial({ vertexColors: true, map: atlasTexture, alphaTest: 0.4, side: THREE.DoubleSide });
      } else {
        mat = new THREE.MeshBasicMaterial({ vertexColors: true, map: atlasTexture, transparent: true, opacity: 0.72, depthWrite: false, side: THREE.DoubleSide });
      }
      mat.color.setScalar(brightness);
      meshes[kind] = new THREE.Mesh(geo, mat);
      meshes[kind].matrixAutoUpdate = false;
      scene.add(meshes[kind]);
    });
    UI.setStatusBar(null, Store.cellCount(), Store.size);
    UI.renderLayers();
    sceneDirty = true;
  }
  Store.on(function (what) {
    if (what === 'cells' || what === 'layers') requestRebuild();
    else if (what === 'size') { rebuildFrameAndGrid(); requestRebuild(); syncSizeInputs(); }
  });

  function syncSizeInputs() {
    var sx = document.getElementById('size-x'), sy = document.getElementById('size-y'), sz = document.getElementById('size-z');
    if (sx) sx.value = Store.size.x;
    if (sy) sy.value = Store.size.y;
    if (sz) sz.value = Store.size.z;
  }

  // ══════════ raycast (voxel DDA) ══════════
  function raycastVoxel(clientX, clientY) {
    var rect = canvasEl.getBoundingClientRect();
    var nx = ((clientX - rect.left) / rect.width) * 2 - 1;
    var ny = -((clientY - rect.top) / rect.height) * 2 + 1;
    var camActive = activeCamera();
    var origin = new THREE.Vector3(), dir = new THREE.Vector3();
    if (useOrtho) {
      dir.set(0, 0, -1).applyQuaternion(camActive.quaternion).normalize();
      origin.set(nx, ny, 0.5).unproject(camActive);
    } else {
      origin.copy(camActive.position);
      dir.set(nx, ny, 0.5).unproject(camActive).sub(origin).normalize();
    }
    var s = Store.size;
    // Amanatides & Woo
    var ox = origin.x, oy = origin.y, oz = origin.z;
    var stepX = Math.sign(dir.x) || 1, stepY = Math.sign(dir.y) || 1, stepZ = Math.sign(dir.z) || 1;
    var tDeltaX = Math.abs(1 / (dir.x || 1e-9)), tDeltaY = Math.abs(1 / (dir.y || 1e-9)), tDeltaZ = Math.abs(1 / (dir.z || 1e-9));
    var vx = Math.floor(ox), vy = Math.floor(oy), vz = Math.floor(oz);
    var tMaxX = ((stepX > 0 ? vx + 1 - ox : ox - vx) * tDeltaX);
    var tMaxY = ((stepY > 0 ? vy + 1 - oy : oy - vy) * tDeltaY);
    var tMaxZ = ((stepZ > 0 ? vz + 1 - oz : oz - vz) * tDeltaZ);
    var face = [0, 0, 0], t = 0;
    for (var i = 0; i < 512; i++) {
      if (vx >= 0 && vy >= 0 && vz >= 0 && vx < s.x && vy < s.y && vz < s.z) {
        if (Store.getCell(vx, vy, vz)) {
          return { pos: [vx, vy, vz], normal: face, t: t };
        }
      } else {
        // could be outside; keep marching until we exit the far box
        var far = Math.max(s.x, s.y, s.z) + 2;
        if (vx < -far || vy < -far || vz < -far || vx > far * 2 || vy > far * 2 || vz > far * 2) return null;
      }
      if (tMaxX < tMaxY && tMaxX < tMaxZ) { vx += stepX; t = tMaxX; tMaxX += tDeltaX; face = [-stepX, 0, 0]; }
      else if (tMaxY < tMaxZ) { vy += stepY; t = tMaxY; tMaxY += tDeltaY; face = [0, -stepY, 0]; }
      else { vz += stepZ; t = tMaxZ; tMaxZ += tDeltaZ; face = [0, 0, -stepZ]; }
      // stop if we've gone far past the structure
      if (t > 500) return null;
    }
    return null;
  }

  /**
   * Intersect the pick ray with the y=0 ground plane. Used for HUD coordinates and as
   * a drag anchor when the pointer is over empty space.
   */
  function groundPoint(clientX, clientY) {
    var rect = canvasEl.getBoundingClientRect();
    var nx = ((clientX - rect.left) / rect.width) * 2 - 1;
    var ny = -((clientY - rect.top) / rect.height) * 2 + 1;
    var camActive = activeCamera();
    var origin = new THREE.Vector3(), dir = new THREE.Vector3();
    if (useOrtho) {
      dir.set(0, 0, -1).applyQuaternion(camActive.quaternion).normalize();
      origin.set(nx, ny, 0.5).unproject(camActive);
    } else {
      origin.copy(camActive.position);
      dir.set(nx, ny, 0.5).unproject(camActive).sub(origin).normalize();
    }
    if (Math.abs(dir.y) < 1e-6) return null;
    var t = -origin.y / dir.y;
    if (t < 0) return null;
    var p = origin.clone().addScaledVector(dir, t);
    var s = Store.size;
    return [
      Math.max(0, Math.min(s.x - 1, Math.floor(p.x))),
      0,
      Math.max(0, Math.min(s.z - 1, Math.floor(p.z)))
    ];
  }

  // ══════════ tools & pointer ══════════
  var painting = false, lastPaintKey = null, moveDrag = null;

  function setTool(t) {
    Editor.tool = t;
    Editor.anchor = null;
    painting = false;
    UI.setActiveTool(t);
    hideDragHelpers();
    sceneDirty = true;
  }

  function hideDragHelpers() {
    ghostBox.visible = false; ghostFill.visible = false;
    anchorBox.visible = false;
  }

  Editor.setTool = setTool;
  Editor.setSelectedBlock = function (id, states) {
    Editor.selectedBlock = id;
    Editor.selectedStates = states || {};
    UI.syncSelectedTile();
  };
  Editor.setState = function (name, value) {
    Editor.selectedStates[name] = value;
  };

  function blockAt(x, y, z) { return Store.getCell(x, y, z); }

  function applyPlaceAt(cellPos, normal) {
    var x = cellPos[0] + normal[0], y = cellPos[1] + normal[1], z = cellPos[2] + normal[2];
    var pk = x + ',' + y + ',' + z;
    if (pk === lastPaintKey) return;
    lastPaintKey = pk;
    if (!Store.inBounds(x, y, z)) { UI.setStatusMsg('Edge of structure'); return; }
    // placing water on a solid block toggles waterlogged; on empty space places a water source
    if (Editor.selectedBlock === 'minecraft:water' || Editor.selectedBlock === 'minecraft:flowing_water') {
      var existing = Store.getCell(x, y, z);
      if (existing && existing.id !== 'minecraft:water' && existing.id !== 'minecraft:flowing_water') {
        Store.setWaterlogged(x, y, z, true);
        UI.setStatusMsg('Waterlogged ' + existing.id.replace(/^minecraft:/, ''));
        return;
      }
    }
    var current = Store.getCell(x, y, z);
    if (current) { UI.setStatusMsg('Occupied — pick another face'); return; }
    Store.setBlock(x, y, z, Editor.selectedBlock, Editor.selectedStates);
    UI.setStatusMsg('');
  }

  function applyEraseAt(cellPos) {
    var pk = cellPos[0] + ',' + cellPos[1] + ',' + cellPos[2];
    if (pk === lastPaintKey) return;
    lastPaintKey = pk;
    var c = Store.getCell(cellPos[0], cellPos[1], cellPos[2]);
    if (!c) return;
    if (c.water) { Store.setWaterlogged(cellPos[0], cellPos[1], cellPos[2], false); UI.setStatusMsg('Removed water'); return; }
    Store.setBlock(cellPos[0], cellPos[1], cellPos[2], null);
  }

  function applyEyedropper(cellPos) {
    var c = Store.getCell(cellPos[0], cellPos[1], cellPos[2]);
    if (!c) return;
    UI.selectBlock(c.id, true);
    Editor.setSelectedBlock(c.id, Object.assign({}, c.states));
    UI.renderGrid();
    UI.setStatusMsg('Picked ' + c.id.replace(/^minecraft:/, ''));
  }

  function applyReplace(cellPos) {
    var target = Store.getCell(cellPos[0], cellPos[1], cellPos[2]);
    if (!target) { UI.setStatusMsg('Click a placed block to replace its type'); return; }
    var fromId = target.id;
    var region = Editor.selection || null;
    var n = Store.replaceBlocks(fromId, Editor.selectedBlock, Editor.selectedStates, region);
    UI.setStatusMsg('Replaced ' + n + ' × ' + fromId.replace(/^minecraft:/, ''));
  }

  function selectionRegion() { return Editor.selection ? { min: Editor.selection.min.slice(), max: Editor.selection.max.slice() } : null; }

  function commitDrag(a, b) {
    var region = Store.regionOf(a, b);
    switch (Editor.tool) {
      case 'fill': {
        var note = Editor.fillMode;
        Store.fillRegion(region.min[0], region.min[1], region.min[2], region.max[0], region.max[1], region.max[2],
          Editor.selectedBlock, Editor.selectedStates, Editor.fillMode);
        UI.setStatusMsg('Filled ' + regionSize(region));
        break;
      }
      case 'line':
        Store.lineRegion(a[0], a[1], a[2], b[0], b[1], b[2], Editor.selectedBlock, Editor.selectedStates);
        UI.setStatusMsg('Line drawn');
        break;
      case 'sphere':
        Store.sphereRegion(region.min[0], region.min[1], region.min[2], region.max[0], region.max[1], region.max[2],
          Editor.selectedBlock, Editor.selectedStates, Editor.sphereFilled);
        UI.setStatusMsg('Sphere created');
        break;
      case 'select':
        Editor.selection = region;
        UI.showSelectionBar(region);
        break;
    }
    Editor.anchor = null;
    hideDragHelpers();
    sceneDirty = true;
  }

  function regionSize(r) {
    return (r.max[0]-r.min[0]+1) + '×' + (r.max[1]-r.min[1]+1) + '×' + (r.max[2]-r.min[2]+1);
  }

  function updateHover(clientX, clientY) {
    var hit = raycastVoxel(clientX, clientY);
    if (hit) { hoverPos = hit.pos; hoverNormal = hit.normal; }
    else { hoverPos = null; hoverNormal = null; }
    // HUD coords
    var coords = hoverPos || groundPoint(clientX, clientY);
    UI.setStatusBar(coords, null, null);

    if (Editor.anchor && hoverPos) {
      // dragging — show anchor→hover preview
      var a = Editor.anchor, b = hoverPos;
      var region = Store.regionOf(a, b);
      if (Editor.tool === 'select') {
        setBoxToRegion(anchorBox, region.min, region.max);
        anchorBox.visible = true;
      } else {
        setBoxToRegion(ghostBox, region.min, region.max);
        setBoxToRegion(ghostFill, region.min, region.max);
        ghostBox.visible = true; ghostFill.visible = true;
      }
      ghostBox.material.color.set(Editor.tool === 'select' ? 0xffd75e : 0x8ee04a);
      sceneDirty = true;
      return;
    }
    // idle hover ghost
    if (hoverPos && hoverNormal) {
      if (Editor.tool === 'place') {
        var px = hoverPos[0] + hoverNormal[0], py = hoverPos[1] + hoverNormal[1], pz = hoverPos[2] + hoverNormal[2];
        if (Store.inBounds(px, py, pz) && !Store.getCell(px, py, pz)) setBoxToCell(ghostBox, px, py, pz);
        else ghostBox.visible = false;
        ghostFill.visible = false;
      } else if (Editor.tool === 'erase') {
        setBoxToCell(ghostBox, hoverPos[0], hoverPos[1], hoverPos[2]);
        ghostBox.material.color.set(0xff6b5e);
        ghostFill.visible = false;
      } else if (Editor.tool === 'eyedropper' || Editor.tool === 'replace') {
        setBoxToCell(ghostBox, hoverPos[0], hoverPos[1], hoverPos[2]);
        ghostBox.material.color.set(0xffffff);
        ghostFill.visible = false;
      } else {
        ghostBox.visible = false; ghostFill.visible = false;
      }
      if (Editor.tool === 'place') ghostBox.material.color.set(0x8ee04a);
    } else {
      ghostBox.visible = false; ghostFill.visible = false;
    }
    sceneDirty = true;
  }

  // selection move ghost: show current offset
  function updateSelectionMesh() {
    if (Editor.selection) {
      setBoxToRegion(selectionBox, Editor.selection.min, Editor.selection.max);
      setBoxToRegion(selectionFill, Editor.selection.min, Editor.selection.max);
      UI.showSelectionBar(Editor.selection);
    } else {
      selectionBox.visible = false; selectionFill.visible = false;
      UI.showSelectionBar(null);
    }
  }

  function canvasPoint(e) {
    var t = (e.touches && e.touches.length) ? e.touches[0] : e;
    return { x: t.clientX, y: t.clientY };
  }

  function onPointerDown(e) {
    if (window.PlayMode && PlayMode.isActive()) return;
    var p = canvasPoint(e);
    lastPaintKey = null;
    if (e.button === 2) { startPan(p); return; }
    var hit = raycastVoxel(p.x, p.y);
    if (Editor.tool === 'move') {
      if (Editor.selection && hit && pointInRegion(hit.pos, Editor.selection)) {
        moveDrag = { start: hit.pos, orig: { min: Editor.selection.min.slice(), max: Editor.selection.max.slice() }, moved: false };
        return;
      }
    }
    if (!hit) {
      // allow starting fill/select drags on empty space via ground point
      var g = groundPoint(p.x, p.y);
      if (g && (Editor.tool === 'fill' || Editor.tool === 'select' || Editor.tool === 'line' || Editor.tool === 'sphere')) {
        Editor.anchor = g;
        setBoxToCell(anchorBox, g[0], g[1], g[2]);
        anchorBox.material.color.set(Editor.tool === 'select' ? 0xffd75e : 0x8ee04a);
        anchorBox.visible = true;
      }
      return;
    }
    switch (Editor.tool) {
      case 'place':
        painting = true; lastPaintKey = null;
        applyPlaceAt(hit.pos, hit.normal);
        sceneDirty = true;
        break;
      case 'erase':
        painting = true; lastPaintKey = null;
        applyEraseAt(hit.pos);
        break;
      case 'eyedropper':
        applyEyedropper(hit.pos);
        break;
      case 'replace':
        applyReplace(hit.pos);
        break;
      case 'fill': case 'line': case 'sphere': case 'select':
        Editor.anchor = hit.pos.slice();
        setBoxToCell(anchorBox, hit.pos[0], hit.pos[1], hit.pos[2]);
        anchorBox.material.color.set(Editor.tool === 'select' ? 0xffd75e : 0x8ee04a);
        anchorBox.visible = true;
        // clear previous selection when starting a fresh select-drag
        if (Editor.tool === 'select') { Editor.selection = null; updateSelectionMesh(); }
        break;
    }
    updateHover(p.x, p.y);
  }

  function onPointerMove(e) {
    if (window.PlayMode && PlayMode.isActive()) return;
    var p = canvasPoint(e);
    if (panState) { doPan(p); return; }
    if (orbitState) { doOrbit(p); return; }
    if (moveDrag) {
      var hit = raycastVoxel(p.x, p.y);
      var dest = hit ? hit.pos : groundPoint(p.x, p.y);
      if (dest) {
        var dx = dest[0] - moveDrag.start[0], dy = dest[1] - moveDrag.start[1], dz = dest[2] - moveDrag.start[2];
        var min = [moveDrag.orig.min[0] + dx, moveDrag.orig.min[1] + dy, moveDrag.orig.min[2] + dz];
        var max = [moveDrag.orig.max[0] + dx, moveDrag.orig.max[1] + dy, moveDrag.orig.max[2] + dz];
        Editor.selection = { min: min, max: max };
        moveDrag.delta = [dx, dy, dz];
        moveDrag.moved = true;
        selectionBox.visible = false; selectionFill.visible = false;
        setBoxToRegion(anchorBox, min, max);
        anchorBox.material.color.set(0x8ee04a);
        anchorBox.visible = true;
        sceneDirty = true;
      }
      return;
    }
    if (painting) {
      var hit2 = raycastVoxel(p.x, p.y);
      if (hit2) {
        if (Editor.tool === 'place') applyPlaceAt(hit2.pos, hit2.normal);
        else if (Editor.tool === 'erase') applyEraseAt(hit2.pos);
      }
      return;
    }
    updateHover(p.x, p.y);
  }

  function onPointerUp(e) {
    if (window.PlayMode && PlayMode.isActive()) return;
    var p = canvasPoint(e);
    if (panState) { endPan(); return; }
    if (orbitState) { endOrbit(); return; }
    if (moveDrag) {
      if (moveDrag.moved && moveDrag.delta) {
        Store.moveRegion(moveDrag.orig, moveDrag.delta[0], moveDrag.delta[1], moveDrag.delta[2]);
      }
      anchorBox.visible = false;
      Editor.selection = moveDrag.orig && moveDrag.moved
        ? { min: [moveDrag.orig.min[0] + moveDrag.delta[0], moveDrag.orig.min[1] + moveDrag.delta[1], moveDrag.orig.min[2] + moveDrag.delta[2]],
            max: [moveDrag.orig.max[0] + moveDrag.delta[0], moveDrag.orig.max[1] + moveDrag.delta[1], moveDrag.orig.max[2] + moveDrag.delta[2]] }
        : (moveDrag.orig || Editor.selection);
      moveDrag = null;
      updateSelectionMesh();
      sceneDirty = true;
      return;
    }
    painting = false;
    lastPaintKey = null;
    if (Editor.anchor) {
      var hit = raycastVoxel(p.x, p.y);
      var g = hit ? hit.pos : groundPoint(p.x, p.y);
      if (g) commitDrag(Editor.anchor, g);
      else { Editor.anchor = null; hideDragHelpers(); }
      updateHover(p.x, p.y);
    }
  }

  function pointInRegion(pos, r) {
    return pos[0] >= r.min[0] && pos[0] <= r.max[0] && pos[1] >= r.min[1] && pos[1] <= r.max[1] && pos[2] >= r.min[2] && pos[2] <= r.max[2];
  }

  // ══════════ camera input: orbit / pan / zoom ══════════
  var orbitState = null, panState = null;
  var lastPinchDist = 0;

  function startOrbit(p) { orbitState = { x: p.x, y: p.y }; }
  function doOrbit(p) {
    var dx = p.x - orbitState.x, dy = p.y - orbitState.y;
    orbitState = { x: p.x, y: p.y };
    cam.theta -= dx * 0.0072;
    cam.phi = Math.max(0.08, Math.min(Math.PI - 0.08, cam.phi - dy * 0.0062));
    applyCamera();
    sceneDirty = true;
  }
  function endOrbit() { orbitState = null; }
  function startPan(p) { panState = { x: p.x, y: p.y }; }
  function doPan(p) {
    var dx = p.x - panState.x, dy = p.y - panState.y;
    panState = { x: p.x, y: p.y };
    var panScale = cam.radius * 0.0016;
    var right = new THREE.Vector3();
    var forward = new THREE.Vector3();
    activeCamera().getWorldDirection(forward);
    right.crossVectors(forward, new THREE.Vector3(0, 1, 0)).normalize();
    var up = new THREE.Vector3().crossVectors(right, forward).normalize();
    cam.target.addScaledVector(right, -dx * panScale);
    cam.target.addScaledVector(up, dy * panScale);
    applyCamera();
    sceneDirty = true;
  }
  function endPan() { panState = null; }

  function bindPointer() {
    canvasEl.addEventListener('mousedown', function (e) {
      if (window.PlayMode && PlayMode.isActive()) return;
      var p = canvasPoint(e);
      if (e.button === 0) {
        if (e.altKey) { startOrbit(p); return; }
        onPointerDown(e);
      } else if (e.button === 1) { e.preventDefault(); startPan(p); }
      else if (e.button === 2) { startOrbit(p); }
    });
    window.addEventListener('mousemove', onPointerMove);
    window.addEventListener('mouseup', onPointerUp);
    canvasEl.addEventListener('wheel', function (e) {
      if (window.PlayMode && PlayMode.isActive()) return;
      e.preventDefault();
      var factor = Math.pow(1.0011, e.deltaY);
      cam.radius = Math.max(4, Math.min(120, cam.radius * factor));
      applyCamera();
      sceneDirty = true;
    }, { passive: false });
    canvasEl.addEventListener('contextmenu', function (e) { e.preventDefault(); });

    // touch: 1 finger = tool/orbit? Tools win on tap; orbit drag with 1 finger when starting on empty or when tool is none — simpler: 1 finger tool, 2 finger orbit/pinch/pan
    var touchMode = null, touchStart = null, pinchStart = 0, panMid = null;
    canvasEl.addEventListener('touchstart', function (e) {
      if (window.PlayMode && PlayMode.isActive()) return;
      if (e.touches.length === 1) {
        touchMode = 'tap';
        touchStart = canvasPoint(e);
        onPointerDown(e);
      } else if (e.touches.length === 2) {
        touchMode = 'camera';
        painting = false; Editor.anchor = null; hideDragHelpers();
        var t0 = e.touches[0], t1 = e.touches[1];
        pinchStart = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
        panMid = { x: (t0.clientX + t1.clientX) / 2, y: (t0.clientY + t1.clientY) / 2, theta: cam.theta, phi: cam.phi, radius: cam.radius, target: cam.target.clone() };
        e.preventDefault();
      }
    }, { passive: false });
    canvasEl.addEventListener('touchmove', function (e) {
      if (window.PlayMode && PlayMode.isActive()) return;
      if (touchMode === 'camera' && e.touches.length === 2) {
        var t0 = e.touches[0], t1 = e.touches[1];
        var dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
        cam.radius = Math.max(4, Math.min(120, panMid.radius * (pinchStart / Math.max(20, dist))));
        var mx = (t0.clientX + t1.clientX) / 2, my = (t0.clientY + t1.clientY) / 2;
        cam.theta = panMid.theta - (mx - panMid.x) * 0.008;
        cam.phi = Math.max(0.08, Math.min(Math.PI - 0.08, panMid.phi - (my - panMid.y) * 0.006));
        applyCamera();
        sceneDirty = true;
        e.preventDefault();
      } else if (e.touches.length === 1) {
        onPointerMove(e);
        e.preventDefault();
      }
    }, { passive: false });
    canvasEl.addEventListener('touchend', function (e) {
      if (window.PlayMode && PlayMode.isActive()) return;
      if (touchMode === 'tap') onPointerUp(e);
      if (e.touches.length === 0) { touchMode = null; }
    });
  }

  // ══════════ UI wiring ══════════
  function bindUI() {
    document.getElementById('btnUndo').addEventListener('click', function () { Store.undo(); syncUndoRedo(); });
    document.getElementById('btnRedo').addEventListener('click', function () { Store.redo(); syncUndoRedo(); });

    document.getElementById('btnExport').addEventListener('click', openExportDialog);
    document.getElementById('btnImport').addEventListener('click', function () {
      if (window.AndroidBridge && window.AndroidBridge.pickMcstructure) {
        window.AndroidBridge.pickMcstructure();
      } else {
        document.getElementById('file-import').click();
      }
    });
    document.getElementById('file-import').addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      if (!f) return;
      var reader = new FileReader();
      reader.onload = function () { importMcstructureBytes(new Uint8Array(reader.result), f.name); };
      reader.readAsArrayBuffer(f);
      e.target.value = '';
    });

    document.getElementById('btnSave').addEventListener('click', function () { UI.openDialog('dialog-save'); });
    document.getElementById('btnLoad').addEventListener('click', function () { UI.openDialog('dialog-save'); });
    document.getElementById('btnSettings').addEventListener('click', function () { syncSettingsDialog(); UI.openDialog('dialog-settings'); });
    document.getElementById('btnHelp').addEventListener('click', function () { UI.openDialog('dialog-help'); });
    document.getElementById('btn-save-confirm').addEventListener('click', function () {
      UI.doSave(document.getElementById('save-name').value);
    });

    document.getElementById('btn-export-share').addEventListener('click', function () { doExport(true); });
    document.getElementById('btn-export-download').addEventListener('click', function () { doExport(false); });

    document.getElementById('selection-bar').addEventListener('click', function (e) {
      var b = e.target.closest('button'); if (!b) return;
      var op = b.dataset.selOp;
      var r = selectionRegion(); if (!r) return;
      var height = r.max[1] - r.min[1] + 1;
      switch (op) {
        case 'fill': Store.fillInRegion(r, Editor.selectedBlock, Editor.selectedStates); break;
        case 'delete': Store.deleteInRegion(r); break;
        case 'rotCW': Store.transformRegion(r, 'rotCW', 'Rotate CW'); break;
        case 'rotCCW': Store.transformRegion(r, 'rotCCW', 'Rotate CCW'); break;
        case 'mirrorX': Store.transformRegion(r, 'mirrorX', 'Mirror X'); break;
        case 'mirrorZ': Store.transformRegion(r, 'mirrorZ', 'Mirror Z'); break;
        case 'dup': Store.copyRegionTo(r, 0, height + 1, 0); break;
        case 'layer': Store.assignLayerToRegion(r, Store.activeLayerId); break;
        case 'clear': Editor.selection = null; break;
      }
      updateSelectionMesh();
      sceneDirty = true;
    });

    document.getElementById('view-presets').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-view]'); if (!b) return;
      $$('#view-presets button[data-view]').forEach(function (x) { x.classList.toggle('active', x === b); });
      var s = Store.size, cy = s.y * 0.4;
      if (b.dataset.view === 'iso') { cam.theta = Math.PI * 0.25; cam.phi = 1.05; }
      else if (b.dataset.view === 'front') { cam.theta = Math.PI; cam.phi = Math.PI / 2.15; }
      else if (b.dataset.view === 'side') { cam.theta = Math.PI / 2; cam.phi = Math.PI / 2.15; }
      else if (b.dataset.view === 'top') { cam.phi = 0.05; }
      cam.target.set(s.x / 2, cy, s.z / 2);
      applyCamera(); sceneDirty = true;
    });
    document.getElementById('btnOrtho').addEventListener('click', function () {
      useOrtho = !useOrtho;
      this.classList.toggle('active', useOrtho);
      applyCamera(); sceneDirty = true;
    });
    document.getElementById('btnGrid').addEventListener('click', function () {
      gridEnabled = !gridEnabled;
      gridHelper.visible = gridEnabled; frameLines.visible = gridEnabled;
      this.classList.toggle('active', gridEnabled);
      sceneDirty = true;
    });
    document.getElementById('btnAO').addEventListener('click', function () {
      aoEnabled = !aoEnabled;
      this.classList.toggle('active', aoEnabled);
      document.getElementById('opt-ao').checked = aoEnabled;
      requestRebuild();
    });

    document.getElementById('opt-ao').addEventListener('change', function () {
      aoEnabled = this.checked;
      document.getElementById('btnAO').classList.toggle('active', aoEnabled);
      requestRebuild();
    });
    document.getElementById('opt-grid').addEventListener('change', function () {
      gridEnabled = this.checked;
      gridHelper.visible = gridEnabled; frameLines.visible = gridEnabled;
      document.getElementById('btnGrid').classList.toggle('active', gridEnabled);
      sceneDirty = true;
    });
    document.getElementById('opt-brightness').addEventListener('input', function () {
      brightness = this.value / 100;
      ['opaque', 'cutout', 'translucent'].forEach(function (k) { if (meshes[k]) meshes[k].material.color.setScalar(brightness); });
      sceneDirty = true;
    });
    document.getElementById('opt-ghost').addEventListener('input', function () {
      ghostOpacity = this.value / 100;
      if (ghostFill) ghostFill.material.opacity = ghostOpacity;
      sceneDirty = true;
    });
    document.getElementById('btn-apply-size').addEventListener('click', function () {
      var nx = +document.getElementById('size-x').value, ny = +document.getElementById('size-y').value, nz = +document.getElementById('size-z').value;
      Store.resize(nx, ny, nz);
      rebuildFrameAndGrid();
      rebuildMeshes();
      UI.setStatusBar(null, null, Store.size);
      UI.toast('Structure resized to ' + Store.size.x + '×' + Store.size.y + '×' + Store.size.z);
    });
    document.getElementById('btn-clear-all').addEventListener('click', function () {
      if (window.confirm('Delete EVERY block in the structure? This can be undone with Ctrl+Z, but it is a big operation.')) {
        Store.clearAll();
        UI.closeDialogs();
        UI.toast('Structure cleared');
      }
    });

    syncUndoRedo();
  }

  function $$(sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); }

  function rebuildFrameAndGrid() {
    var s = Store.size;
    scene.remove(frameLines); frameLines.geometry.dispose();
    frameLines = makeFrameLines(s);
    frameLines.visible = gridEnabled;
    scene.add(frameLines);
    // rebuild grid lines
    scene.remove(gridHelper); gridHelper.geometry.dispose();
    var pts = [];
    for (var i = 0; i <= s.x; i++) pts.push(i, 0.002, 0, i, 0.002, s.z);
    for (var j = 0; j <= s.z; j++) pts.push(0, 0.002, j, s.x, 0.002, j);
    var g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    gridHelper = new THREE.LineSegments(g, gridHelper.material);
    gridHelper.visible = gridEnabled;
    scene.add(gridHelper);
    cam.target.set(s.x / 2, s.y * 0.4, s.z / 2);
    applyCamera();
  }

  function syncUndoRedo() {
    document.getElementById('btnUndo').disabled = !Store.canUndo();
    document.getElementById('btnRedo').disabled = !Store.canRedo();
    var u = document.getElementById('btnUndo'), r = document.getElementById('btnRedo');
    u.title = Store.canUndo() ? 'Undo: ' + Store.undoLabel() + ' (Ctrl+Z)' : 'Nothing to undo';
    r.title = Store.canRedo() ? 'Redo: ' + Store.redoLabel() + ' (Ctrl+Y)' : 'Nothing to redo';
  }
  Store.on(function () { syncUndoRedo(); });

  function syncSettingsDialog() {
    document.getElementById('opt-ao').checked = aoEnabled;
    document.getElementById('opt-grid').checked = gridEnabled;
    document.getElementById('size-x').value = Store.size.x;
    document.getElementById('size-y').value = Store.size.y;
    document.getElementById('size-z').value = Store.size.z;
  }

  // ══════════ export / import ══════════
  function exportSizeInfo() {
    try {
      var bytes = Store.exportMcstructure();
      return { bytes: bytes, sizeKB: (bytes.length / 1024).toFixed(1) };
    } catch (e) { return null; }
  }

  function openExportDialog() {
    UI.openDialog('dialog-export');
    document.getElementById('export-name').value = 'structure.mcstructure';
    var summary = document.getElementById('export-summary');
    summary.textContent = 'Building export…';
    setTimeout(function () {
      var info = exportSizeInfo();
      if (!info) { summary.textContent = 'Export failed — see console.'; return; }
      summary.textContent = Store.cellCount().toLocaleString() + ' blocks · palette + ' + info.sizeKB + ' KB NBT · format v1 (Bedrock 1.26)';
    }, 30);
  }

  function bytesToBase64(bytes) {
    var CHUNK = 0x8000, i = 0, out = [];
    while (i < bytes.length) {
      var slice = bytes.subarray(i, i + CHUNK);
      out.push(String.fromCharCode.apply(null, slice));
      i += CHUNK;
    }
    return btoa(out.join(''));
  }

  function importMcstructureBytes(bytes, name) {
    try {
      var size = Store.importMcstructure(bytes);
      rebuildFrameAndGrid();
      rebuildMeshes();
      UI.setStatusBar(null, null, Store.size);
      UI.toast('Imported ' + (name || '.mcstructure') + ' (' + size.x + '×' + size.y + '×' + size.z + ')');
    } catch (e) {
      console.error(e);
      UI.toast('Import failed: ' + e.message, true);
    }
  }

  function doExport(share) {
    var name = (document.getElementById('export-name').value || 'structure.mcstructure').trim();
    if (!/\.mcstructure$/i.test(name)) name += '.mcstructure';
    var bytes;
    try { bytes = Store.exportMcstructure(); }
    catch (e) { console.error(e); UI.toast('Export failed: ' + e.message, true); return; }
    var base64 = bytesToBase64(bytes);
    if (window.AndroidBridge && window.AndroidBridge.shareMcstructure) {
      if (share) window.AndroidBridge.shareMcstructure(name, base64);
      else window.AndroidBridge.saveMcstructureToDownloads(name, base64);
      UI.closeDialogs();
      return;
    }
    // browser fallback: download
    var blob = new Blob([bytes], { type: 'application/octet-stream' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 2000);
    UI.closeDialogs();
    UI.toast('Downloaded ' + name);
  }

  // called by the Android bridge when the app is opened from a .mcstructure file
  window.receiveMcstructure = function (name, base64) {
    var bin = atob(base64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    importMcstructureBytes(bytes, name);
  };

  // ══════════ autosave ══════════
  function autosaveRestore() {
    try {
      var saved = localStorage.getItem('ss-autosave');
      if (saved && Store.cellCount() === 0) {
        Store.deserialize(saved);
        rebuildFrameAndGrid();
        rebuildMeshes();
        UI.toast('Restored your autosaved build');
      }
    } catch (e) { console.warn('autosave restore failed', e); }
    setInterval(function () {
      try {
        if (Store.cellCount() > 0) localStorage.setItem('ss-autosave', Store.serialize());
      } catch (e) {}
    }, 240000);
    window.addEventListener('beforeunload', function () {
      try { if (Store.cellCount() > 0) localStorage.setItem('ss-autosave', Store.serialize()); } catch (e) {}
    });
  }

  // ══════════ keyboard ══════════
  function bindKeys() {
    window.addEventListener('keydown', function (e) {
      var tag = (e.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
      var meta = e.ctrlKey || e.metaKey;
      var playActive = window.PlayMode && PlayMode.isActive && PlayMode.isActive();
      if (meta && (e.key === 'z' || e.key === 'Z')) { e.preventDefault(); if (e.shiftKey) Store.redo(); else Store.undo(); syncUndoRedo(); if (playActive) PlayMode.rebuildMeshes(); return; }
      if (meta && (e.key === 'y' || e.key === 'Y')) { e.preventDefault(); Store.redo(); syncUndoRedo(); if (playActive) PlayMode.rebuildMeshes(); return; }
      if (playActive) return; // play mode owns the keyboard (movement, fly, hotbar, pause)
      if (meta && (e.key === 's' || e.key === 'S')) { e.preventDefault(); UI.openDialog('dialog-save'); return; }
      if (meta && (e.key === 'e' || e.key === 'E')) { e.preventDefault(); openExportDialog(); return; }
      if (e.key === 'Escape') { Editor.selection = null; Editor.anchor = null; hideDragHelpers(); updateSelectionMesh(); return; }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (Editor.selection) { Store.deleteInRegion(selectionRegion()); Editor.selection = null; updateSelectionMesh(); sceneDirty = true; }
        return;
      }
      if (e.key === 'g' || e.key === 'G') { document.getElementById('btnGrid').click(); return; }
      var tools = ['place', 'erase', 'fill', 'line', 'sphere', 'select', 'move', 'replace', 'eyedropper'];
      var n = parseInt(e.key, 10);
      if (n >= 1 && n <= 9) { Editor.setTool(tools[n - 1]); return; }
    });
  }

  // Host API for Play mode (playmode.js): editor resources + view switching
  window.__editor = {
    get scene() { return scene; },
    get canvas() { return canvasEl; },
    get renderer() { return renderer; },
    get atlasTexture() { return atlasTexture; },
    get atlasMeta() { return atlasMeta; },
    get atlasImg() { return atlasTexture ? atlasTexture.image : null; },
    get catalogById() { return catalogById; },
    getBrightness: function () { return brightness; },
    getAO: function () { return aoEnabled; },
    hideForPlay: function () {
      ['opaque', 'cutout', 'translucent'].forEach(function (k) {
        if (meshes[k]) { scene.remove(meshes[k]); meshes[k].geometry.dispose(); meshes[k] = null; }
      });
      if (gridHelper) gridHelper.visible = false;
      if (frameLines) frameLines.visible = false;
      if (skyDome) skyDome.visible = false;
      [ghostBox, ghostFill, anchorBox, selectionBox, selectionFill].forEach(function (m) { if (m) m.visible = false; });
      scene.fog = new THREE.Fog(0x6fa8dc, 55, 185);
    },
    showAfterPlay: function () {
      if (skyDome) skyDome.visible = true;
      if (gridHelper) gridHelper.visible = gridEnabled;
      if (frameLines) frameLines.visible = true;
      scene.fog = new THREE.Fog(0x0b0f0a, 120, 260);
      renderer.setClearColor(0x0b0f0a, 1);
      rebuildMeshes();
    }
  };

  // debug hook (used by automated smoke tests; harmless in production)
  window.__SS = {
    meshes: meshes, Store: Store,
    get scene() { return scene; },
    get camera() { return camera; },
    get renderer() { return renderer; },
    get gridHelper() { return gridHelper; },
    get cam() { return cam; }
  };

  // ══════════ render loop ══════════
  var lastFrame = 0;
  function loop() {
    requestAnimationFrame(loop);
    var playActive = window.PlayMode && PlayMode.isActive && PlayMode.isActive();
    if (playActive && PlayMode.frame) PlayMode.frame();
    // render on demand; idle = skip GPU work (play mode always renders)
    if (!playActive && !sceneDirty && performance.now() - lastFrame < 400) return;
    lastFrame = performance.now();
    sceneDirty = false;
    renderer.render(scene, activeCamera());
  }

})();
