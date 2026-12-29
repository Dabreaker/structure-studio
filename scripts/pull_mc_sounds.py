#!/usr/bin/env python3
"""
Pulls Bedrock vanilla SFX at BUILD TIME and decodes them for the play-mode sound bank.
Fetches from the official Mojang bedrock-samples repo (same one as pull_mc_assets.py).
No assets are stored in git — outputs go into <out>/sounds/*.ogg + <out>/sound_manifest.json.
Needs: python3 (stdlib), network, git. Decoding uses vgmstream-cli (downloaded release)
and ffmpeg (PATH, or pip imageio-ffmpeg).

Output (into <out>):
  sounds/<kind>/<name>.ogg     kind ∈ {step, dig, liquid}
  sound_manifest.json          { available: true, files: [...], source, license }
"""
import argparse, io, json, os, re, shutil, subprocess, sys, urllib.request, zipfile

REPO_URL = 'https://github.com/Mojang/bedrock-samples.git'
SPARSE_PATHS = [
    'resource_pack/sounds/step',
    'resource_pack/sounds/dig',
    'resource_pack/sounds/liquid',
    'resource_pack/sounds.json',
    'version.json',
]
VGMSTREAM_ZIP = 'https://github.com/vgmstream/vgmstream/releases/download/r2168/vgmstream-linux.zip'
VGMSTREAM_SHA256 = None  # pinned tag is enough; assets verified by successful decode

# material stems → file names we ship (matches audio.js packFileFor prefixes)
MATERIALS = ['grass', 'gravel', 'wood', 'stone', 'sand', 'snow']
LIQUIDS = ['splash', 'splash2', 'water']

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
        run(['git', 'sparse-checkout', 'add', '--skip-checks'] + SPARSE_PATHS, cwd=work)
    else:
        os.makedirs(work, exist_ok=True)
        if os.listdir(work):
            shutil.rmtree(work); os.makedirs(work)
        print('cloning (blob:none, sparse) bedrock-samples ...')
        run(['git', 'clone', '--depth', '1', '--filter=blob:none', '--sparse', REPO_URL, work])
        run(['git', 'sparse-checkout', 'set', '--skip-checks'] + SPARSE_PATHS, cwd=work)
    run(['git', 'checkout', '-q', 'main'], cwd=work)

def ensure_vgmstream(bin_dir):
    exe = os.path.join(bin_dir, 'vgmstream-cli')
    if os.path.isfile(exe) and os.access(exe, os.X_OK):
        return exe
    os.makedirs(bin_dir, exist_ok=True)
    print('downloading vgmstream-cli (r2168) ...')
    with urllib.request.urlopen(VGMSTREAM_ZIP, timeout=120) as r:
        data = r.read()
    if VGMSTREAM_SHA256:
        import hashlib
        if hashlib.sha256(data).hexdigest() != VGMSTREAM_SHA256:
            sys.exit('vgmstream-linux.zip sha256 mismatch')
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        z.extractall(bin_dir)
    # zip may contain ./vgmstream-cli or a top folder
    for root, _, files in os.walk(bin_dir):
        if 'vgmstream-cli' in files:
            exe = os.path.join(root, 'vgmstream-cli')
            os.chmod(exe, 0o755)
            return exe
    sys.exit('vgmstream-cli not found in downloaded zip')

def ensure_ffmpeg():
    on_path = shutil.which('ffmpeg')
    if on_path:
        return on_path
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        pass
    print('ffmpeg not on PATH — installing imageio-ffmpeg via pip ...')
    run([sys.executable, '-m', 'pip', 'install', '--quiet', 'imageio-ffmpeg'])
    import imageio_ffmpeg
    return imageio_ffmpeg.get_ffmpeg_exe()

def pick_fsb_files(sounds_dir):
    picked = []  # (kind, out_name, fsb_path)
    for kind in ('step', 'dig'):
        d = os.path.join(sounds_dir, kind)
        if not os.path.isdir(d):
            continue
        for f in sorted(os.listdir(d)):
            m = re.match(r'^(%s)(\d*)\.fsb$' % '|'.join(MATERIALS), f)
            if m:
                picked.append((kind, f[:-4] + '.ogg', os.path.join(d, f)))
    liq = os.path.join(sounds_dir, 'liquid')
    for f in sorted(os.listdir(liq)):
        stem = f[:-4]
        if f.endswith('.fsb') and stem in LIQUIDS:
            picked.append(('liquid', stem + '.ogg', os.path.join(liq, f)))
    return picked

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', required=True, help='output dir (gets sounds/ + sound_manifest.json)')
    ap.add_argument('--work', default=None, help='scratch dir for the bedrock-samples sparse clone')
    args = ap.parse_args()

    work = args.work or os.path.join(os.path.dirname(os.path.abspath(__file__)), '.mc-sounds-work')
    ensure_sparse_repo(work)
    sounds_dir = os.path.join(work, 'resource_pack', 'sounds')
    vgm = ensure_vgmstream(os.path.join(work, 'bin'))
    ffmpeg = ensure_ffmpeg()

    manifest_files = []
    out_sounds = os.path.join(args.out, 'sounds')
    total_bytes = 0
    picked = pick_fsb_files(sounds_dir)
    if len(picked) < 40:
        sys.exit('only %d sound files found in the sparse checkout — refusing to ship a broken pack' % len(picked))
    for kind, name, fsb in picked:
        dst_dir = os.path.join(out_sounds, kind)
        os.makedirs(dst_dir, exist_ok=True)
        wav = os.path.join(dst_dir, name[:-4] + '.wav')
        dst = os.path.join(dst_dir, name)
        r = subprocess.run([vgm, '-o', wav, fsb], capture_output=True, text=True)
        if r.returncode != 0 or not os.path.isfile(wav):
            sys.stderr.write('vgmstream failed on %s\n%s\n' % (fsb, r.stdout + r.stderr))
            sys.exit(1)
        r = subprocess.run([ffmpeg, '-y', '-loglevel', 'error', '-i', wav,
                            '-ac', '1', '-ar', '22050', '-c:a', 'libvorbis', '-q:a', '3', dst],
                           capture_output=True, text=True)
        os.remove(wav)
        if r.returncode != 0:
            sys.stderr.write('ffmpeg failed on %s\n%s\n' % (wav, r.stderr))
            sys.exit(1)
        manifest_files.append('%s/%s' % (kind, name))
        total_bytes += os.path.getsize(dst)

    os.makedirs(args.out, exist_ok=True)
    version = 'unknown'
    try:
        version = json.load(open(os.path.join(work, 'version.json'))).get('latest', {}).get('version', 'unknown')
    except Exception:
        pass
    manifest = {
        'available': True,
        'files': sorted(manifest_files),
        'count': len(manifest_files),
        'source': 'Mojang bedrock-samples (github.com/Mojang/bedrock-samples) %s' % version,
        'license': 'Mojang resource pack license — used at build time only, never committed',
    }
    with open(os.path.join(args.out, 'sound_manifest.json'), 'w') as f:
        json.dump(manifest, f, indent=2)
    print('pull_mc_sounds: OK — %d files, %d KB → %s' % (len(manifest_files), total_bytes // 1024, out_sounds))

if __name__ == '__main__':
    main()
