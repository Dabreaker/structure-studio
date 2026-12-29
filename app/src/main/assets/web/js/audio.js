/* Structure Studio — sound bank.
   Default: WebAudio-synthesized SFX (license-free, zero assets).
   Optional: real Bedrock sounds pulled at build time into mc/sound_manifest.json
   (see scripts/pull_mc_audio.py). If the manifest is absent or a file fails,
   every sound silently falls back to the synthesized version. */
(function (global) {
  'use strict';

  var ctx = null, master = null;
  function ensure() {
    if (!ctx) {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = 0.42;
      master.connect(ctx.destination);
    }
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }

  function now() { return ctx ? ctx.currentTime : 0; }

  function tone(freqA, freqB, dur, type, vol, delay) {
    var c = ensure(); if (!c) return;
    var t = now() + (delay || 0);
    var o = c.createOscillator(), g = c.createGain();
    o.type = type || 'triangle';
    o.frequency.setValueAtTime(freqA, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(1, freqB), t + dur);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol || 0.5, t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(master);
    o.start(t); o.stop(t + dur + 0.02);
  }

  function noise(dur, filterType, freqA, freqB, vol, delay, Q) {
    var c = ensure(); if (!c) return;
    var t = now() + (delay || 0);
    var len = Math.max(1, (dur * c.sampleRate) | 0);
    var buf = c.createBuffer(1, len, c.sampleRate);
    var d = buf.getChannelData(0);
    for (var i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
    var src = c.createBufferSource(); src.buffer = buf;
    var f = c.createBiquadFilter(); f.type = filterType || 'lowpass'; f.Q.value = Q || 0.8;
    f.frequency.setValueAtTime(freqA || 1000, t);
    f.frequency.exponentialRampToValueAtTime(Math.max(20, freqB || (freqA || 1000)), t + dur);
    var g = c.createGain();
    g.gain.setValueAtTime(vol || 0.5, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f); f.connect(g); g.connect(master);
    src.start(t);
  }

  var lastStep = 0;

  function synth(name) {
    switch (name) {
      case 'place':
        noise(0.05, 'bandpass', 1800, 900, 0.35);
        tone(520, 380, 0.09, 'triangle', 0.5);
        return;
      case 'break':
        noise(0.22, 'lowpass', 2400, 300, 0.6);
        tone(220, 90, 0.18, 'square', 0.22);
        return;
      case 'step': {
        var t = Date.now();
        if (t - lastStep < 170) return;   // throttle footsteps
        lastStep = t;
        noise(0.055, 'bandpass', 700 + Math.random() * 300, 500, 0.16, 0, 1.4);
        return;
      }
      case 'splash':
        noise(0.34, 'bandpass', 1400, 350, 0.4, 0, 1.1);
        tone(320, 140, 0.28, 'sine', 0.2);
        return;
      case 'hurt':
        tone(340, 180, 0.18, 'sawtooth', 0.3);
        return;
      case 'click':
        tone(880, 880, 0.035, 'square', 0.18);
        return;
      case 'fly':
        tone(660, 990, 0.12, 'sine', 0.25);
        return;
      case 'world':
        tone(392, 392, 0.16, 'triangle', 0.4, 0);
        tone(523, 523, 0.16, 'triangle', 0.4, 0.14);
        tone(659, 659, 0.16, 'triangle', 0.4, 0.28);
        tone(784, 784, 0.3, 'triangle', 0.45, 0.42);
        return;
      case 'eat':
        noise(0.08, 'bandpass', 500, 700, 0.3, 0);
        noise(0.08, 'bandpass', 500, 700, 0.3, 0.12);
        noise(0.08, 'bandpass', 500, 700, 0.3, 0.24);
        return;
      default:
        noise(0.08, 'bandpass', 900, 600, 0.25);
    }
  }

  // ─────────── optional Bedrock pack (build-time) ───────────
  var pack = null;           // {files: [...], buffers: {}} once loaded
  var packAttempted = false;

  function loadPack() {
    if (packAttempted) return;
    packAttempted = true;
    var useBridge = window.AndroidBridge && typeof window.AndroidBridge.readAssetText === 'function';
    var text = null;
    try {
      if (useBridge) text = window.AndroidBridge.readAssetText('mc/sound_manifest.json');
    } catch (e) { /* fall through to fetch */ }
    var manifestP;
    if (text) {
      try { manifestP = Promise.resolve(JSON.parse(text)); }
      catch (e) { manifestP = Promise.resolve(null); }
    } else {
      manifestP = fetch('mc/sound_manifest.json')
        .then(function (r) { return r.ok ? r.json() : null; })
        .catch(function () { return null; });
    }
    manifestP.then(function (m) {
      if (m && m.available && Array.isArray(m.files) && m.files.length) {
        pack = { files: m.files, buffers: {} };
        console.log('[audio] Bedrock sound pack loaded:', m.files.length, 'files');
      }
    }).catch(function () {});
  }

  function decodeB64ToArrayBuffer(b64) {
    var bin = atob(b64);
    var len = bin.length;
    var bytes = new Uint8Array(len);
    for (var i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  function packFileFor(kind, material) {
    if (!pack) return null;
    var pref = kind + '/' + material;
    var exact = [];
    for (var i = 0; i < pack.files.length; i++) {
      var f = pack.files[i];
      if (f.indexOf(pref) === 0) exact.push(f);
    }
    if (!exact.length) {
      // fall back to generic stone/grass equivalents
      var fallback = { grass: 'gravel', dirt: 'gravel', sand: 'gravel', snow: 'snow', wood: 'wood', stone: 'stone' }[material] || 'stone';
      for (var j = 0; j < pack.files.length; j++) {
        var f2 = pack.files[j];
        if (f2.indexOf(kind + '/' + fallback) === 0) exact.push(f2);
      }
    }
    if (!exact.length) return null;
    return exact[(Math.random() * exact.length) | 0];
  }

  function playPackFile(file, vol) {
    var c = ensure(); if (!c) return false;
    if (pack.buffers[file]) {
      playBuffer(pack.buffers[file], vol);
      return true;
    }
    var b64 = null;
    try {
      if (window.AndroidBridge && typeof window.AndroidBridge.readAssetB64 === 'function') {
        b64 = window.AndroidBridge.readAssetB64('mc/sounds/' + file);
      }
    } catch (e) { /* ignore */ }
    var promise;
    if (b64) {
      promise = c.decodeAudioData(decodeB64ToArrayBuffer(b64));
    } else {
      promise = fetch('mc/sounds/' + file)
        .then(function (r) { if (!r.ok) throw new Error('404'); return r.arrayBuffer(); })
        .then(function (buf) { return c.decodeAudioData(buf); });
    }
    promise.then(function (audioBuf) {
      pack.buffers[file] = audioBuf;
      playBuffer(audioBuf, vol);
    }).catch(function () { synth(file.split('/')[0]); });
    return true;
  }

  function playBuffer(audioBuf, vol) {
    var src = ctx.createBufferSource();
    src.buffer = audioBuf;
    var g = ctx.createGain();
    g.gain.value = vol == null ? 0.8 : vol;
    src.connect(g); g.connect(master);
    src.start();
  }

  function materialOf(blockId) {
    var id = String(blockId || '').replace(/^minecraft:/, '');
    if (/grass|fern|leaves|vine|tall_grass|tallgrass|flower|poppy|dandelion|sapling|bush/.test(id)) return 'grass';
    if (/dirt|gravel|sand|snow/.test(id)) return 'gravel';
    if (/log|planks|wood|fence|door|trapdoor|chest|crafting|barrel|slab.*wood|stairs.*wood/.test(id)) return 'wood';
    if (/glass|pane/.test(id)) return 'stone';
    return 'stone';
  }

  global.SoundBank = {
    init: function () { loadPack(); },
    play: function (name, opts) {
      opts = opts || {};
      try {
        ensure();
        if (pack) {
          var kind = name === 'place' || name === 'break' || name === 'step' ? (name === 'step' ? 'step' : (name === 'break' ? 'dig' : 'step')) : null;
          if (kind) {
            var mat = materialOf(opts.material);
            var f = packFileFor(kind, mat);
            if (f && playPackFile(f, name === 'step' ? 0.35 : 0.7)) return;
          } else if (name === 'splash') {
            var sf = packFileFor('liquid', 'water');
            var alt = pack && pack.files.filter(function (x) { return x.indexOf('liquid/splash') === 0; })[0];
            var pick = sf || alt;
            if (pick && playPackFile(pick, 0.7)) return;
          }
        }
        synth(name);
      } catch (e) { /* audio must never crash the game */ }
    },
    materialOf: materialOf,
    packAvailable: function () { return !!pack; }
  };
})(typeof window !== 'undefined' ? window : globalThis);
