"""Minimal Truevision TGA decoder (uncompressed & RLE, no colormap)."""
import struct

class TGAError(Exception):
    pass

def decode(path):
    d = open(path, 'rb').read()
    if len(d) < 18:
        raise TGAError('too short')
    idlen = d[0]
    colormap_type = d[1]
    image_type = d[2]
    if colormap_type != 0:
        raise TGAError('colormapped TGAs are not supported')
    width, height = struct.unpack_from('<HH', d, 12)
    bpp = d[16]
    descriptor = d[17]
    if width == 0 or height == 0:
        raise TGAError('bad dimensions')
    if image_type not in (2, 10):
        raise TGAError('unsupported image type %d' % image_type)
    if bpp not in (24, 32):
        raise TGAError('unsupported bpp %d' % bpp)
    bytes_per_px = bpp // 8
    top_left = bool(descriptor & 0x20)
    p = 18 + idlen
    px = bytearray(width * height * 4)
    if image_type == 2:
        expected = width * height * bytes_per_px
        if len(d) - p < expected:
            raise TGAError('truncated pixel data')
        for i in range(width * height):
            b, g, r = d[p], d[p + 1], d[p + 2]
            a = d[p + 3] if bytes_per_px == 4 else 255
            p += bytes_per_px
            px[i * 4:i * 4 + 4] = bytes((r, g, b, a))
    else:  # RLE type 10
        remaining = width * height
        i = 0
        while remaining > 0:
            header = d[p]; p += 1
            count = (header & 0x7F) + 1
            if header & 0x80:  # run
                b, g, r = d[p], d[p + 1], d[p + 2]
                a = d[p + 3] if bytes_per_px == 4 else 255
                p += bytes_per_px
                remaining -= count
                for _ in range(count):
                    px[i * 4:i * 4 + 4] = bytes((r, g, b, a)); i += 1
            else:  # raw
                remaining -= count
                for _ in range(count):
                    b, g, r = d[p], d[p + 1], d[p + 2]
                    a = d[p + 3] if bytes_per_px == 4 else 255
                    p += bytes_per_px
                    px[i * 4:i * 4 + 4] = bytes((r, g, b, a)); i += 1
    if not top_left:  # flip vertically (origin bottom-left)
        row = width * 4
        buf = bytearray(len(px))
        for y in range(height):
            src = (height - 1 - y) * row
            buf[y * row:(y + 1) * row] = px[src:src + row]
        px = buf
    return width, height, bytes(px)
