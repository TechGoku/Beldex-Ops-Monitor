#!/usr/bin/env python3
"""Generate the PWA icons (stdlib only): a green pulse line on a dark tile."""
import math
import os
import struct
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "public", "icons")
DESKTOP = os.path.join(HERE, "..", "desktop", "icons")
# Status palette (reserved for state): good / warning / critical / unknown
STATUS = {"ok": (0x0A, 0xAC, 0x23), "warn": (0xFB, 0xB3, 0x15), "crit": (0xDC, 0x3C, 0x3D), "unknown": (0x9C, 0x9C, 0x9C)}
BG = (0x19, 0x19, 0x19)
FG = (0x0A, 0xAC, 0x23)
PULSE = [(0.16, 0.56), (0.36, 0.56), (0.44, 0.34), (0.55, 0.74), (0.63, 0.46), (0.69, 0.56), (0.84, 0.56)]
STROKE = 0.075


def seg_dist(px, py, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def in_round_rect(x, y, r):
    cx = min(max(x, r), 1 - r)
    cy = min(max(y, r), 1 - r)
    return math.hypot(x - cx, y - cy) <= r


def render(size, mode, fg=FG):
    """mode: 'icon' (rounded tile), 'maskable' (full bleed, safe zone), 'badge' (white on transparent)."""
    ss = 3
    scale, off = (0.72, 0.14) if mode == "maskable" else (1.0, 0.0)
    pts = [(off + x * scale, off + y * scale) for x, y in PULSE]
    segs = list(zip(pts, pts[1:]))
    half = STROKE * scale / 2 if mode != "badge" else STROKE * 1.5 / 2
    if mode == "badge":
        pts = [(x, y) for x, y in PULSE]
        segs = list(zip(pts, pts[1:]))
    rows = []
    for j in range(size):
        row = bytearray([0])
        for i in range(size):
            bg_cov = fg_cov = 0
            for sj in range(ss):
                for si in range(ss):
                    x = (i + (si + 0.5) / ss) / size
                    y = (j + (sj + 0.5) / ss) / size
                    if mode == "icon":
                        inside = in_round_rect(x, y, 0.22)
                    else:
                        inside = mode == "maskable"
                    hit = 0.25 < y < 0.85 and min(seg_dist(x, y, a[0], a[1], b[0], b[1]) for a, b in segs) <= half
                    if hit:
                        fg_cov += 1
                    elif inside:
                        bg_cov += 1
            n = ss * ss
            if mode == "badge":
                row += bytes((255, 255, 255, round(255 * fg_cov / n)))
                continue
            a = (bg_cov + fg_cov) / n
            if a == 0:
                row += b"\x00\x00\x00\x00"
                continue
            c = [round((BG[k] * bg_cov + fg[k] * fg_cov) / (bg_cov + fg_cov)) for k in range(3)]
            row += bytes((c[0], c[1], c[2], round(255 * a)))
        rows.append(bytes(row))
    return rows


def write_png(path, size, rows):
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(b"".join(rows), 9)) + chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(png)


def main():
    os.makedirs(OUT, exist_ok=True)
    for name, size, mode in [
        ("icon-192.png", 192, "icon"),
        ("icon-512.png", 512, "icon"),
        ("icon-maskable-512.png", 512, "maskable"),
        ("apple-touch-icon.png", 180, "maskable"),
        ("badge-72.png", 72, "badge"),
    ]:
        write_png(os.path.join(OUT, name), size, render(size, mode))
        print("wrote", name)
    os.makedirs(DESKTOP, exist_ok=True)
    write_png(os.path.join(DESKTOP, "icon-512.png"), 512, render(512, "icon"))
    for name, color in STATUS.items():
        for size, suffix in ((32, ""), (64, "@2x")):
            write_png(os.path.join(DESKTOP, "tray-%s%s.png" % (name, suffix)), size, render(size, "icon", color))
    print("wrote desktop icons")
    poly = " ".join("%g,%g" % (x * 64, y * 64) for x, y in PULSE)
    svg = ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
           '<rect width="64" height="64" rx="14" fill="#191919"/>'
           '<polyline points="%s" fill="none" stroke="#0aac23" stroke-width="%g" '
           'stroke-linecap="round" stroke-linejoin="round"/></svg>\n') % (poly, STROKE * 64)
    with open(os.path.join(OUT, "icon.svg"), "w") as f:
        f.write(svg)
    print("wrote icon.svg")


if __name__ == "__main__":
    main()
