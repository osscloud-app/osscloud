#!/usr/bin/env python3
"""Generate the launcher's PNG icons with no dependencies (stdlib only).

Design: navy rounded square with a 2x2 grid of coloured tiles ("apps").
    python3 scripts/make-icons.py
"""
import struct
import zlib
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "launcher" / "icons"
BG = (15, 23, 42)
TILES = [(79, 70, 229), (22, 163, 74), (234, 88, 12), (30, 111, 217)]


def inside_round_rect(x, y, x0, y0, x1, y1, r):
    if x < x0 or x >= x1 or y < y0 or y >= y1:
        return False
    cx = min(max(x, x0 + r), x1 - r)
    cy = min(max(y, y0 + r), y1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def render(size, maskable):
    # Maskable icons must keep content inside the central 80% safe zone and
    # fill the whole canvas with background.
    pad = size * (0.20 if maskable else 0.0)
    bg_radius = 0 if maskable else size * 0.22
    inner = size - 2 * pad
    gap = inner * 0.08
    margin = inner * 0.20
    tile = (inner - 2 * margin - gap) / 2
    tile_r = tile * 0.24
    rows = []
    for y in range(size):
        row = bytearray([0])  # filter: none
        for x in range(size):
            px, py = x + 0.5, y + 0.5
            if not inside_round_rect(px, py, 0, 0, size, size, bg_radius):
                row += bytes((0, 0, 0, 0))
                continue
            colour = BG
            for i, c in enumerate(TILES):
                tx = pad + margin + (i % 2) * (tile + gap)
                ty = pad + margin + (i // 2) * (tile + gap)
                if inside_round_rect(px, py, tx, ty, tx + tile, ty + tile, tile_r):
                    colour = c
                    break
            row += bytes((*colour, 255))
        rows.append(bytes(row))
    raw = b"".join(rows)

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    for name, size, maskable in [("icon-192.png", 192, False), ("icon-512.png", 512, False), ("maskable-512.png", 512, True)]:
        (OUT / name).write_bytes(render(size, maskable))
        print("wrote", OUT / name)
