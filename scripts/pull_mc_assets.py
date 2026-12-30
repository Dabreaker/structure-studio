#!/usr/bin/env python3
"""
Pulls Minecraft Bedrock vanilla assets at BUILD TIME from the official
Mojang bedrock-samples repo and packs them into a compact texture atlas +
block catalog used by the app. Designed to run on Colab: needs python3
(stdlib only) and git with network access. No assets are stored in git.

Usage: pull_mc_assets.py --out <dir> [--work <dir>]
Output (into <dir>):
  atlas.png     RGBA texture atlas (frame 0 of animated tiles)
  atlas.json    atlas grid info + per-block face cells + render classes
  catalog.json  every vanilla block: display name, states, shape

Shape classes implemented by the mesher: cube, cross, slab, stairs (incl. 1.26 corner
state), door, trapdoor, fence, fence_gate, wall, pane, plate, carpet, snowlayer,
bed, cake, speleothem (pointed_dripstone/icicle), cluster (amethyst/ice crystals).
  manifest.json vanilla version, palette version int, counts, attribution
"""
import argparse, collections, json, math, os, re, shutil, struct, subprocess, sys, zlib

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import tga

REPO_URL = 'https://github.com/Mojang/bedrock-samples.git'
SPARSE_PATHS = [
    'resource_pack/textures/blocks',
    'resource_pack/textures/colormap',
    'resource_pack/textures/terrain_texture.json',
    'resource_pack/textures/flipbook_textures.json',
    'resource_pack/textures/texture_list.json',
    'resource_pack/blocks.json',
    'resource_pack/manifest.json',
    'resource_pack/texts/en_US.lang',
    'metadata/vanilladata_modules/mojang-blocks.json',
    'version.json',
]
TINT_STEMS = {
    'grass_top', 'grass_side', 'tallgrass', 'fern', 'large_fern', 'short_grass',
    'grass', 'leaves_oak', 'leaves_birch', 'leaves_spruce', 'leaves_acacia',
    'leaves_jungle', 'leaves_dark_oak', 'leaves_cherry', 'leaves_mangrove',
    'leaves_pale_oak', 'leaves_azalea', 'azalea_leaves', 'flowering_azalea_leaves',
    'jungle_leaves', 'oak_leaves', 'birch_leaves', 'spruce_leaves',
    'acacia_leaves', 'dark_oak_leaves', 'mangrove_leaves', 'cherry_leaves',
    'vine', 'sugar_cane', 'bamboo_sapling',
}
MISSING = '\x00missing'

def run(cmd, cwd=None):
    r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True)
    if r.returncode != 0:
        sys.stderr.write('FAILED: %s\n%s\n%s\n' % (' '.join(cmd), r.stdout, r.stderr))
        sys.exit(1)
    return r.stdout

def ensure_sparse_repo(work):
    if os.path.isdir(os.path.join(work, '.git')):
        print('refreshing existing sparse checkout at', work)
        run(['git', 'fetch', '--depth', '1', 'origin', 'main'], cwd=work)
        run(['git', 'reset', '--hard', 'FETCH_HEAD'], cwd=work)
    else:
        os.makedirs(work, exist_ok=True)
        if os.listdir(work):
            shutil.rmtree(work); os.makedirs(work)
        print('cloning (blob:none, sparse) bedrock-samples ...')
        run(['git', 'clone', '--depth', '1', '--filter=blob:none', '--sparse', REPO_URL, work])
    run(['git', 'sparse-checkout', 'set', '--skip-checks'] + SPARSE_PATHS, cwd=work)
    run(['git', 'checkout', '-q', 'main'], cwd=work)

def load_json_loose(path):
    src = open(path, 'r', encoding='utf-8').read()
    src = re.sub(r'^\s*//.*$', '', src, flags=re.M)      # strip // line comments
    src = re.sub(r'/\*.*?\*/', '', src, flags=re.S)     # strip /* */ comments
    return json.loads(src)

def png_write(path, width, height, rgba):
    def chunk(tag, data):
        c = zlib.crc32(tag + data)
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', c)
    stride = width * 4
    raw = b''.join(b'\x00' + rgba[y * stride:(y + 1) * stride] for y in range(height))
    ihdr = struct.pack('>IIBBBBB', width, height, 8, 6, 0, 0, 0)
    with open(path, 'wb') as f:
        f.write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) +
                chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b''))

def png_read(path):
    data = open(path, 'rb').read()
    assert data[:8] == b'\x89PNG\r\n\x1a\n', path
    p = 8; width = height = 0; idat = b''; color = 6; bitdepth = 8; inter = 0
    palette = None; trns = None
    while p < len(data):
        ln = struct.unpack_from('>I', data, p)[0]; tag = data[p + 4:p + 8]
        chunk = data[p + 8:p + 8 + ln]
        p += 12 + ln
        if tag == b'IHDR':
            width, height, bitdepth, color, comp, filt, inter = struct.unpack('>IIBBBBB', chunk)
            assert color in (6, 2, 0, 4, 3), (path, color)
            assert bitdepth in (1, 2, 4, 8), (path, bitdepth)
            assert color == 3 or bitdepth == 8, (path, color, bitdepth)
        elif tag == b'PLTE':
            palette = [bytes(chunk[i:i + 3]) for i in range(0, len(chunk), 3)]
        elif tag == b'tRNS':
            trns = chunk
        elif tag == b'IDAT':
            idat += chunk
        elif tag == b'IEND':
            break
    channels = {6: 4, 2: 3, 0: 1, 4: 2, 3: 1}[color]
    bpp_bytes = max(1, (bitdepth * channels) // 8)
    raw = zlib.decompress(idat)
    passes = [(0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4),
              (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2)] if inter else [(0, 0, 1, 1)]
    canvas = {}   # (x, y) -> channel bytes
    pos = 0
    for (x0, y0, dx, dy) in passes:
        pw = (width - x0 + dx - 1) // dx if width > x0 else 0
        ph = (height - y0 + dy - 1) // dy if height > y0 else 0
        if pw == 0 or ph == 0:
            continue
        if bitdepth == 8:
            stride = pw * channels
        else:
            stride = (pw * bitdepth + 7) // 8
        prev = bytearray(stride)
        for y in range(ph):
            filt = raw[pos]; pos += 1
            line = bytearray(raw[pos:pos + stride]); pos += stride
            if filt == 1:
                for i in range(bpp_bytes, stride): line[i] = (line[i] + line[i - bpp_bytes]) & 0xFF
            elif filt == 2:
                for i in range(stride): line[i] = (line[i] + prev[i]) & 0xFF
            elif filt == 3:
                for i in range(stride):
                    a = line[i - bpp_bytes] if i >= bpp_bytes else 0
                    line[i] = (line[i] + ((a + prev[i]) >> 1)) & 0xFF
            elif filt == 4:
                for i in range(stride):
                    a = line[i - bpp_bytes] if i >= bpp_bytes else 0
                    b = prev[i]
                    c = prev[i - bpp_bytes] if i >= bpp_bytes else 0
                    pa = abs(b - c); pb = abs(a - c); pc = abs(a + b - 2 * c)
                    pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                    line[i] = (line[i] + pr) & 0xFF
            for x in range(pw):
                if bitdepth == 8:
                    px = bytes(line[x * channels:(x + 1) * channels])
                else:
                    bit_off = x * bitdepth
                    byte_idx = bit_off // 8
                    shift = 8 - bitdepth - (bit_off % 8)
                    mask = (1 << bitdepth) - 1
                    px = bytes(((line[byte_idx] >> shift) & mask,))
                canvas[(x0 + x * dx, y0 + y * dy)] = px
            prev = line
    out = bytearray(width * height * 4)
    for y in range(height):
        for x in range(width):
            px = canvas[(x, y)]
            o = y * width * 4 + x * 4
            if color == 6:
                out[o:o+4] = px
            elif color == 2:
                out[o:o+4] = px + b'\xff'
            elif color == 0:
                out[o:o+4] = bytes((px[0], px[0], px[0], 255))
            elif color == 4:
                out[o:o+4] = bytes((px[0], px[0], px[0], px[1]))
            elif color == 3:
                idx = px[0]
                rgb = palette[idx] if palette and idx < len(palette) else b'\xff\x00\xff'
                a = trns[idx] if trns and idx < len(trns) else 255
                out[o:o+4] = rgb + bytes((a,))
    return width, height, bytes(out)

def load_texture(tex_root, rel):
    """rel = 'textures/blocks/foo' → (w, h, rgba). Handles png & tga."""
    base = os.path.join(tex_root, rel)
    for cand in (base + '.png', base + '.tga', base):
        if os.path.isfile(cand):
            if cand.endswith('.tga'):
                w, h, px = tga.decode(cand)
                return w, h, px
            return png_read(cand)
    return None

def checker_tile(size=16):
    rgba = bytearray(size * size * 4)
    for y in range(size):
        for x in range(size):
            on = ((x // 4) + (y // 4)) % 2 == 0
            c = (255, 0, 255, 255) if on else (24, 24, 24, 255)
            rgba[(y * size + x) * 4:(y * size + x) * 4 + 4] = bytes(c)
    return size, size, bytes(rgba)

def stem_of(path):
    return os.path.basename(path).rsplit('.', 1)[0]

def is_grayish(px, i):
    r, g, b = px[i], px[i + 1], px[i + 2]
    mx = max(r, g, b); mn = min(r, g, b)
    return mx - mn < 24

def tint_grayish(px, tint):
    out = bytearray(len(px))
    tr, tg, tb = tint
    for i in range(0, len(px), 4):
        r, g, b, a = px[i], px[i + 1], px[i + 2], px[i + 3]
        if a > 0 and max(r, g, b) - min(r, g, b) < 24:
            out[i] = (r * tr) // 255
            out[i + 1] = (g * tg) // 255
            out[i + 2] = (b * tb) // 255
            out[i + 3] = a
        else:
            out[i:i + 4] = px[i:i + 4]
    return bytes(out)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', required=True)
    ap.add_argument('--work', default=os.path.join('build', 'mc-assets-src'))
    args = ap.parse_args()
    out_dir = args.out
    os.makedirs(out_dir, exist_ok=True)
    work = args.work

    ensure_sparse_repo(work)
    RP = os.path.join(work, 'resource_pack')

    blocks_cfg = load_json_loose(os.path.join(RP, 'blocks.json'))
    terrain = load_json_loose(os.path.join(RP, 'textures', 'terrain_texture.json'))['texture_data']
    # blocks.json mixes camelCase legacy keys (seaLantern, tripWire, pistonArmCollision ...)
    norm_cfg = {re.sub(r'[^a-z0-9]', '', k.lower()): v
                for k, v in blocks_cfg.items()
                if not k.startswith('_') and k != 'format_version'}
    # Registry id -> texture-carrying legacy resource entry (Bedrock renamed grass -> grass_block; resources kept)
    ALIAS = {'grass_block': 'grass'}
    # No blocks.json entry at all but a terrain key exists (education/technical placeholders we keep)
    TERRAIN_FALLBACK = {'icicle': 'icicle_side', 'iron_chain': 'chain1', 'shelf_mushroom': 'shelf_mushroom_small'}

    def cfg_for(bid):
        real = ALIAS.get(bid, bid)
        c = blocks_cfg.get(real)
        if c is None:
            c = norm_cfg.get(re.sub(r'[^a-z0-9]', '', real.lower()))
        if c is None:
            stem = TERRAIN_FALLBACK.get(bid, real)
            if real in terrain or stem in terrain:
                c = {'textures': stem}
        return c
    flipbooks = load_json_loose(os.path.join(RP, 'textures', 'flipbook_textures.json'))
    van = json.load(open(os.path.join(work, 'metadata/vanilladata_modules/mojang-blocks.json'), encoding='utf-8'))
    version_doc = json.load(open(os.path.join(work, 'version.json'), encoding='utf-8'))
    manifest_src = json.load(open(os.path.join(RP, 'manifest.json'), encoding='utf-8'))

    # ---- display names from en_US.lang
    names = {}
    with open(os.path.join(RP, 'texts', 'en_US.lang'), encoding='utf-8', errors='replace') as f:
        for line in f:
            m = re.match(r'^tile\.([a-z0-9_]+)\.name=(.+)$', line.strip())
            if m:
                names[m.group(1)] = m.group(2).strip()

    # Bedrock legacy ids whose vanilla display names predate wood-type naming —
    # surface them as Oak* so users searching "oak door" find minecraft:wooden_door.
    names['wooden_door'] = 'Oak Door'

    # ---- block state schema from vanilla data
    prop_schema = {}
    for p in van['block_properties']:
        entry = (p['type'], [v['value'] for v in p['values']])
        prop_schema[p['name']] = entry
        prop_schema[p['name'].split(':')[-1]] = entry
    vanilla_blocks = {}
    for item in van['data_items']:
        vanilla_blocks[item['name']] = item.get('properties', [])

    # ---- resolve texture key (terrain_texture entry) -> file path
    def resolve_key(key):
        e = terrain.get(key)
        if e is None:
            return None
        t = e.get('textures')
        if isinstance(t, str):
            return t
        if isinstance(t, list):
            first = t[0]
            if isinstance(first, dict):
                return first.get('path')
            return first
        if isinstance(t, dict):
            return t.get('path')
        return None

    # ---- catalog: union of blocks.json keys and vanilla data items
    # camelCase keys in blocks.json (seaLantern, tripWire ...) are legacy aliases of
    # registry entries pulled from vanilla data; drop them to avoid bogus duplicate ids.
    block_ids = sorted(set(k for k in blocks_cfg if not k.startswith('_') and k != 'format_version' and k == k.lower())
                       | set(v.split(':', 1)[1] for v in vanilla_blocks))
    # Education Edition placeholders & removed blocks: present in the registry, no texture assets at all.
    EXCLUDE_PREFIXES = ('element_', 'hard_')
    EXCLUDE_EXACT = {'chemical_heat', 'compound_creator', 'lab_table', 'material_reducer',
                     'element_constructor', 'unknown', 'underwater_tnt', 'underwater_torch',
                     'colored_torch_blue', 'colored_torch_green', 'colored_torch_purple', 'colored_torch_red'}
    excluded = sorted(b for b in block_ids if b.startswith(EXCLUDE_PREFIXES) or b in EXCLUDE_EXACT)
    block_ids = [b for b in block_ids if b not in EXCLUDE_EXACT and not b.startswith(EXCLUDE_PREFIXES)]
    print('catalog blocks: %d (blocks.json %d, vanilla %d) — excluded asset-less: %d' % (
        len(block_ids), len(blocks_cfg) - 1, len(vanilla_blocks), len(excluded)))

    # ---- preload colormap for tinting
    grass_map = load_texture(RP, 'textures/colormap/grass')
    tint = (94, 157, 52)  # fallback plains-ish
    if grass_map:
        w, h, px = grass_map
        sx, sy = int(w * 0.44), int(h * 0.62)
        i = (sy * w + sx) * 4
        tint = (px[i], px[i + 1], px[i + 2])
    print('grass tint sample:', tint)

    # ---- atlas assembly
    cell = 18
    pad = 1
    tile = 16
    atlas_tiles = {}   # file path -> cell index
    missing_img = checker_tile()

    def cell_for(path):
        if path in atlas_tiles:
            return atlas_tiles[path]
        atlas_tiles[path] = len(atlas_tiles)
        return atlas_tiles[path]

    def faces_for(entry):
        t = entry.get('textures') if isinstance(entry, dict) else None
        if t is None:
            if isinstance(entry, dict):
                return None
            return None
        if isinstance(t, str):
            return {k: resolve_key(t) for k in ('down', 'up', 'north', 'south', 'east', 'west')}
        out = {}
        side = t.get('side')
        for k in ('north', 'south', 'east', 'west'):
            v = t.get(k, side if side is not None else t.get('side'))
            if v is not None:
                out[k] = resolve_key(v)
        for k in ('down', 'up'):
            v = t.get(k)
            if v is None:
                v = side if side is not None else None
            if v is not None:
                out[k] = resolve_key(v) if isinstance(v, str) else v
        return out

    catalog = []
    for bid in block_ids:
        cfg = cfg_for(bid)
        props_src = vanilla_blocks.get('minecraft:' + bid, [])
        props = []
        for p in props_src:
            nm = p['name'].split(':')[-1]
            typ, values = prop_schema.get(nm, ('string', []))
            low_type = {'bool': 'bool', 'int': 'int', 'string': 'enum'}.get(typ, 'enum')
            props.append({'name': nm, 'type': low_type, 'values': values})
        faces = None
        ao = 1
        if isinstance(cfg, dict):
            faces = faces_for(cfg)
            ao = 1 if cfg.get('ambient_occlusion', True) else 0
        # blocks.json entry exists but is texture-less (sound-only): the game resolves
        # these through same-name terrain keys (recent blocks whose blocks.json lags).
        if faces is None:
            stem = TERRAIN_FALLBACK.get(bid, ALIAS.get(bid, bid))
            if stem in terrain:
                faces = {k: resolve_key(stem) for k in ('down', 'up', 'north', 'south', 'east', 'west')}
        render = 'cube'
        shape = shape_of(bid)
        crack_cells = None
        if bid == 'brittle_ice':
            crack_cells = [cell_for('textures/blocks/brittle_ice_' + str(i)) for i in range(4)]
        if shape == 'cross':
            render = 'cutout'
        elif bid in ('rail', 'powered_rail', 'golden_rail', 'detector_rail', 'activator_rail'):
            render = 'cutout'
        elif bid in ('air', 'structure_void', 'light_block', 'moving_block', 'invisible_bedrock') or bid.startswith('light_block_'):
            render = 'invisible'
        elif is_translucent(bid):
            render = 'translucent'
        missing = False
        face_cells = {}
        if render == 'invisible':
            pass  # nothing to draw; name-only entries
        elif faces:
            for k, path in faces.items():
                if path is None:
                    missing = True
                    face_cells[k] = cell_for(MISSING)
                    continue
                if load_texture(RP, path) is None:
                    missing = True
                    face_cells[k] = cell_for(MISSING)
                    continue
                face_cells[k] = cell_for(path)
        else:
            missing = True
            for k in ('down', 'up', 'north', 'south', 'east', 'west'):
                face_cells[k] = cell_for(MISSING)
        if not ao:
            ao = 0
        catalog.append({
            'id': 'minecraft:' + bid,
            'name': names.get(ALIAS.get(bid, bid), prettify(bid)),
            'faces': face_cells,
            'ao': ao,
            'render': render,
            'shape': shape,
            'props': props,
            'missing': missing,
            'crack_cells': crack_cells,
        })

    unresolved = [b['id'] for b in catalog if b['missing']]
    if unresolved:
        print('still missing textures (%d):' % len(unresolved))
        for u in unresolved:
            print('  ', u)
    n_cells = len(atlas_tiles)
    cols = math.ceil(math.sqrt(n_cells))
    rows = math.ceil(n_cells / cols)
    cell_px = tile + 2 * pad

    def next_pot(n):
        p = 64
        while p < n: p <<= 1
        return p
    AW, AH = next_pot(cols * cell_px), next_pot(rows * cell_px)
    print('atlas: %d tiles, %dx%d cells, %dx%d px (POT)' % (n_cells, cols, rows, AW, AH))
    atlas = bytearray(AW * AH * 4)

    def paint(cell_idx, w, h, px):
        if w != 16 or h != 16:
            px = resample_nearest(px, w, h, 16, 16)
        col, row = cell_idx % cols, cell_idx // cols
        ox, oy = col * cell_px + pad, row * cell_px + pad
        for y in range(16):
            src = y * 16 * 4
            dst = ((oy + y) * AW + ox) * 4
            atlas[dst:dst + 64] = px[src:src + 64]

    # shelf_mushroom tiles carry a uniform opaque background (169,101,56) instead of alpha —
    # key it out so the bracket-fungi art works as a cutout sprite (derived data, vanilla-bytes-free).
    KEY_ALPHA = {'shelf_mushroom_small': (169, 101, 56, 255), 'shelf_mushroom_large': (169, 101, 56, 255)}

    def flatten_alpha(px, bg):
        br, bgc, bb, _ = bg
        out = bytearray(len(px))
        for i in range(0, len(px), 4):
            a = px[i + 3]
            if a < 128:
                out[i] = br; out[i + 1] = bgc; out[i + 2] = bb
            else:
                out[i] = px[i]; out[i + 1] = px[i + 1]; out[i + 2] = px[i + 2]
            out[i + 3] = 255
        return bytes(out)

    def key_out(px, key):
        out = bytearray(len(px))
        kr, kg, kb, ka = key
        for i in range(0, len(px), 4):
            if px[i] == kr and px[i + 1] == kg and px[i + 2] == kb and px[i + 3] == ka:
                continue  # transparent black
            out[i] = px[i]; out[i + 1] = px[i + 1]; out[i + 2] = px[i + 2]; out[i + 3] = px[i + 3]
        return bytes(out)

    for path, idx in sorted(atlas_tiles.items(), key=lambda kv: kv[1]):
        if path == MISSING:
            paint(idx, 16, 16, missing_img[2])
            continue
        ext_path = None
        for cand in (os.path.join(RP, path + '.png'), os.path.join(RP, path + '.tga'), os.path.join(RP, path)):
            if os.path.isfile(cand):
                ext_path = cand; break
        if ext_path.endswith('.tga'):
            w, h, px = tga.decode(ext_path)
        else:
            w, h, px = png_read(ext_path)
        if h > w:  # animated strip -> frame 0
            px = px[:w * w * 4]
            h = w
        stem = stem_of(path)
        if stem in KEY_ALPHA:
            px = key_out(px, KEY_ALPHA[stem])
        if stem == 'straw_bed':
            # 57% of the bed sprite is transparent, but beds are solid boxes —
            # flatten alpha onto dark planks so every face renders solid (derived data only)
            px = flatten_alpha(px, (111, 79, 44, 255))
        if stem in TINT_STEMS:
            px = tint_grayish(px, tint)
        paint(idx, w, h, px)

    # animated tiles metadata (frame 0 is what we paint)
    animated = {}
    fb_list = flipbooks if isinstance(flipbooks, list) else flipbooks.get('flipbooks', [])
    for e in fb_list:
        tile_key = e.get('atlas_tile')
        if tile_key in terrain:
            rel = resolve_key(tile_key)
            if rel:
                stem = stem_of(rel)
                frames = e.get('frames') or []
                animated[stem] = {'frames': len(frames) if frames else 0,
                                  'ticks': e.get('ticks', 1)}

    png_write(os.path.join(out_dir, 'atlas.png'), AW, AH, bytes(atlas))
    with open(os.path.join(out_dir, 'atlas.json'), 'w', encoding='utf-8') as f:
        json.dump({
            'tile': tile, 'pad': pad, 'cell': cell_px,
            'cols': cols, 'rows': rows, 'width': AW, 'height': AH,
            'animated': animated,
            'sources': {path: idx for path, idx in atlas_tiles.items()},  # debug: cell index -> source texture
            'blocks': {b['id']: dict({'faces': b['faces'], 'ao': b['ao'],
                                      'render': b['render'], 'shape': b['shape'],
                                      'missing': b['missing']},
                                     **({'crack_cells': b['crack_cells']} if b.get('crack_cells') else {}))
                       for b in catalog},
        }, f, separators=(',', ':'))

    with open(os.path.join(out_dir, 'catalog.json'), 'w', encoding='utf-8') as f:
        json.dump([{'id': b['id'], 'name': b['name'], 'props': b['props'],
                    'render': b['render'], 'shape': b['shape']} for b in catalog],
                  f, separators=(',', ':'), ensure_ascii=False)

    ver = str(version_doc['latest']['version'])
    parts = [int(x) for x in ver.split('.')]
    while len(parts) < 4:
        parts.append(0)
    palette_version = (parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]
    with open(os.path.join(out_dir, 'manifest.json'), 'w', encoding='utf-8') as f:
        json.dump({
            'source': 'Mojang bedrock-samples (github.com/Mojang/bedrock-samples)',
            'license': manifest_src.get('modules', [{}])[0].get('type', 'unknown'),
            'vanilla': ver,
            'paletteVersion': palette_version,
            'blockCount': len(catalog),
            'missingTextureBlocks': sum(1 for b in catalog if b['missing']),
            'excludedAssetless': len(excluded),
        }, f, indent=2)
    print('manifest: vanilla %s paletteVersion %d' % (ver, palette_version))
    print('done →', out_dir)

def prettify(bid):
    return ' '.join(w.capitalize() for w in bid.split('_'))

SHAPE_SLAB_EXCLUDE = re.compile(r'(_double_slab)$')

def shape_of(bid):
    if bid in CROSS_EXACT:
        return 'cross'
    if bid.endswith('_double_slab'):
        return 'cube'
    if bid.endswith('_slab'):
        return 'slab'
    if bid.endswith('_stairs'):
        return 'stairs'
    if bid.endswith('_fence_gate'):
        return 'fence_gate'
    if bid.endswith('_fence'):
        return 'fence'
    if bid.endswith('_wall'):
        return 'wall'
    if bid.endswith('_pane') or bid in ('iron_bars',):
        return 'pane'
    if bid.endswith('_door'):
        return 'door'
    if bid == 'trapdoor' or bid.endswith('_trapdoor'):
        return 'trapdoor'
    if bid == 'fence' or bid.endswith('_fence'):
        return 'fence'
    if bid in ('bed', 'straw_bed'):
        return 'bed'
    if bid == 'cake' or bid.endswith('_candle_cake') or bid == 'candle_cake':
        return 'cake'
    if bid in ('pointed_dripstone', 'icicle'):
        return 'speleothem'
    if bid in ('ice_crystal', 'amethyst_cluster', 'small_amethyst_bud', 'medium_amethyst_bud', 'large_amethyst_bud'):
        return 'cluster'
    if bid == 'shelf_mushroom':
        return 'shelf'
    if bid in ('leaf_litter',):
        return 'carpet'
    if bid.endswith('_pressure_plate'):
        return 'plate'
    if bid == 'carpet' or bid.endswith('_carpet'):
        return 'carpet'
    if bid == 'snow_layer':
        return 'snowlayer'
    if bid == 'waterlily' or bid.endswith('_rail') or bid == 'rail':
        return 'plate'
    if bid in ('campfire', 'soul_campfire'):
        return 'plate'
    return 'cube'

CROSS_EXACT = {
    # torches & flame
    'torch', 'soul_torch', 'redstone_torch', 'copper_torch', 'campfire', 'soul_campfire',
    # plants & flowers
    'tallgrass', 'short_grass', 'fern', 'large_fern', 'deadbush',
    'dandelion', 'poppy', 'blue_orchid', 'allium', 'azure_bluet', 'red_tulip',
    'orange_tulip', 'white_tulip', 'pink_tulip', 'oxeye_daisy', 'cornflower',
    'lily_of_the_valley', 'wither_rose', 'sunflower', 'lilac', 'rose_bush',
    'peony', 'pitcher_plant', 'torchflower', 'open_eyeblossom', 'closed_eyeblossom',
    'oak_sapling', 'spruce_sapling', 'birch_sapling', 'jungle_sapling',
    'acacia_sapling', 'dark_oak_sapling', 'mangrove_propagule', 'cherry_sapling',
    'pale_oak_sapling', 'bamboo_sapling', 'azalea', 'flowering_azalea',
    'cactus_flower', 'spore_blossom',
    'red_shrub', 'wildflowers', 'poplar_sapling',
    # crops & stems
    'wheat', 'carrots', 'potatoes', 'beetroots', 'pumpkin_stem', 'melon_stem',
    'attached_pumpkin_stem', 'attached_melon_stem', 'nether_wart', 'torchflower_crop',
    'pitcher_crop', 'cocoa',
    # fungi & small plants
    'red_mushroom', 'brown_mushroom',
    'red_mushroom_block', 'brown_mushroom_block',  # icons (still placeable)
    # other
    'fire', 'soul_fire', 'portal', 'end_portal', 'nether_portal',
    'sugar_cane', 'kelp', 'seagrass', 'tall_seagrass', 'sea_pickle',
    'glow_lichen', 'sculk_vein', 'hanging_roots', 'small_dripleaf',
    'big_dripleaf_stem', 'sprouts', 'lever',
}

def is_translucent(bid):
    if bid == 'water' or bid == 'flowing_water':
        return True
    if bid in ('ice', 'frosted_ice', 'packed_ice', 'blue_ice'):
        return True
    if 'glass' in bid or bid.endswith('_pane') or bid == 'iron_bars':
        return True
    return False

def resample_nearest(px, w, h, tw, th):
    out = bytearray(tw * th * 4)
    for y in range(th):
        sy = (y * h) // th
        for x in range(tw):
            sx = (x * w) // tw
            src = (sy * w + sx) * 4
            out[(y * tw + x) * 4:(y * tw + x) * 4 + 4] = px[src:src + 4]
    return bytes(out)

if __name__ == '__main__':
    main()
