# Structure Studio — Minecraft Bedrock Structure Builder (`structure-studio`)

An Android app for building Minecraft **Bedrock** structures visually in 3D and
exporting them as real `.mcstructure` files that `/structure load` can place in-game.

- 3D voxel editor rendered in WebGL (Three.js) with authentic vanilla textures
- Full vanilla block catalog (~1,380 placeable blocks) with block-state editors
  (facing direction, stairs orientation, slab half, waterlogged, ...)
- Tools: place / erase / fill (filled, hollow, walls, floor, roof) / line / sphere /
  select / move / replace / eyedropper
- Layers (editor-side grouping), favorites, recent blocks, search
- Undo/redo, autosave, named saves in localStorage
- Export `.mcstructure` to Downloads or share via any app; import existing
  `.mcstructure` files by opening them with the app

## Layout

```
app/src/main/java/com/dabreakr/craft/MainActivity.java  WebView host + JS↔Android bridge
app/src/main/assets/web/                                The whole editor (plain HTML/JS)
  index.html  css/app.css  js/app.js  js/ui.js  js/store.js  js/mesh.js  js/nbt.js  js/three.min.js
  mc/                                               ← GENERATED, gitignored (see below)
scripts/pull_mc_assets.py                             Asset pipeline (stdlib-only Python)
scripts/tga.py                                        TGA decoder used by the pipeline
```

## Building

The APK is built on Colab with the
[COLAB APK Builder](https://github.com/Dabreaker/apk-builder-colab) notebook
(`apk-build.json` in this repo tells it which task to run and which SDK to install):
`:app:assembleDebug`, output `app/build/outputs/apk/debug/*.apk`.

> ⚠️ **You cannot produce a working APK without the asset pipeline** — the vanilla
> textures are *not* committed. The `pullMcAssets` Gradle task runs automatically
> before `preBuild` and fetches them from Mojang's official `bedrock-samples`
> repository (needs git + python3 + network access, which Colab has).
> To re-fetch: `./gradlew :app:assembleDebug -PforceAssets=true`
> To build offline after one successful build: the cached outputs under
> `app/build/generated/` are reused automatically.

Local requirements: JDK 17+, Android SDK (platform android-36, build-tools 36.0.0),
git, python3.

## ⚠️ Mojang asset license & redistribution

The textures and the block catalog under `app/src/main/assets/web/mc/` are the
property of **Mojang Studios** (sourced from <https://github.com/Mojang/bedrock-samples>).
The samples repo's license for the resource pack is **"Other"** — it does **not**
grant redistribution rights.

- ✅ **Committing to this repo is deliberately avoided**: `web/mc/` is gitignored and
  generated at build time.
- ✅ Building for personal use from your own clone is fine.
- 🛑 **Publishing an APK you built (even to your own Vercel Blob) publicly is
  redistribution of Mojang's assets.** Do this only with Mojang's permission, or by
  replacing the textures with your own under a compatible license.

If you want a clean-room alternative, ship your own 16×16 texture set and regenerate
the catalog with `scripts/pull_mc_assets.py` pointed at your own assets — the app
itself is MIT-style permissive for you to choose (license TBD by the owner).

## How the export works

`js/store.js` keeps a flat map `key(x,y,z) → { id, states, layer, water }`.
Export writes a vanilla Bedrock `.mcstructure` (NBT):

- `size` = editor bounds; `structure.palette` = air + every unique block id +
  sorted-state serialization, `version` taken from bedrock-samples
  `version.json` (currently **1.26.70.3** → palette version **18499075**);
- layer 0 = blocks, layer 1 = water for waterlogged cells (Bedrock stores
  waterlogged blocks as block + water secondary layer);
- block positions are stored flat: `index = x * (Y * Z) + y * Z + z`.

Import parses an existing `.mcstructure` back into the editor (overwriting the
current build, undoable) — so you can also inspect/edit structures made elsewhere.

## Verified at time of writing

- Byte-level round-trip of `.mcstructure` through the exporter (incl. waterlogged
  cells) — see `js/nbt.js` tests against Mojang's sample structures.
- Headless-browser smoke test of the full editor (palette, place/fill/select,
  undo, export) on every commit of the web bundle.
