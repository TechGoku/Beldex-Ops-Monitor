#!/usr/bin/env python3
"""Regenerate the Android launcher, splash and notification images from the web app's icons.

    python3 android/tools/make_icons.py

Reads  public/icons/icon-512.png            (rounded square, transparent corners)
       public/icons/icon-maskable-512.png   (full-bleed square, glyph in the middle)
Writes android/app/src/main/res/mipmap-*/ and drawable-*/ PNG files.

Run it again whenever the web icons change. Needs Pillow (pip install pillow).
"""
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[2]
ICONS = ROOT / "public" / "icons"
RES = ROOT / "android" / "app" / "src" / "main" / "res"

DENSITIES = {"mdpi": 1.0, "hdpi": 1.5, "xhdpi": 2.0, "xxhdpi": 3.0, "xxxhdpi": 4.0}


def save(img, folder, name):
    out = RES / folder
    out.mkdir(parents=True, exist_ok=True)
    img.save(out / name, optimize=True)


def glyph_alpha(maskable):
    """Alpha mask of the glyph: how far each pixel is from the background colour towards the glyph colour."""
    rgb = maskable.convert("RGB")
    bg = rgb.getpixel((0, 0))
    px = rgb.load()
    w, h = rgb.size
    # The glyph colour is the one furthest from the background.
    fg, far = bg, 0
    for y in range(0, h, 2):
        for x in range(0, w, 2):
            p = px[x, y]
            d = sum((p[i] - bg[i]) ** 2 for i in range(3))
            if d > far:
                fg, far = p, d
    if far == 0:
        raise SystemExit("icon-maskable-512.png is a single colour")
    axis = [fg[i] - bg[i] for i in range(3)]
    alpha = Image.new("L", rgb.size)
    out = alpha.load()
    for y in range(h):
        for x in range(w):
            p = px[x, y]
            t = sum((p[i] - bg[i]) * axis[i] for i in range(3)) / far
            out[x, y] = max(0, min(255, round(t * 255)))
    return alpha, fg, bg


def main():
    icon = Image.open(ICONS / "icon-512.png").convert("RGBA")
    maskable = Image.open(ICONS / "icon-maskable-512.png").convert("RGBA")
    alpha, fg, bg = glyph_alpha(maskable)

    # Adaptive icon foreground: the glyph alone on a transparent 108dp canvas. The maskable
    # icon keeps the glyph inside the middle 60%, which is inside Android's 66dp safe zone.
    foreground = Image.new("RGBA", maskable.size, fg + (0,))
    foreground.putalpha(alpha)

    # Round legacy icon (API 24–25 launchers that ask for one).
    circle = Image.new("L", maskable.size, 0)
    ImageDraw.Draw(circle).ellipse((0, 0, maskable.size[0] - 1, maskable.size[1] - 1), fill=255)
    round_icon = maskable.copy()
    round_icon.putalpha(circle)

    # Notification small icon: white glyph, cropped to a square around it with a little margin.
    box = alpha.point(lambda v: 255 if v > 16 else 0).getbbox()
    cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
    half = max(box[2] - box[0], box[3] - box[1]) / 2 * 1.08
    crop = tuple(round(v) for v in (cx - half, cy - half, cx + half, cy + half))
    white = Image.new("RGBA", maskable.size, (255, 255, 255, 0))
    white.putalpha(alpha)
    small = white.crop(crop)

    for name, scale in DENSITIES.items():
        def sized(img, dp):
            n = round(dp * scale)
            return img.resize((n, n), Image.LANCZOS)

        save(sized(icon, 48), f"mipmap-{name}", "ic_launcher.png")
        save(sized(round_icon, 48), f"mipmap-{name}", "ic_launcher_round.png")
        save(sized(foreground, 108), f"mipmap-{name}", "ic_launcher_foreground.png")
        save(sized(icon, 128), f"drawable-{name}", "splash.png")
        save(sized(small, 24), f"drawable-{name}", "ic_notification.png")

    print("glyph colour  #%02x%02x%02x" % fg)
    print("icon background #%02x%02x%02x  (keep res/values/colors.xml 'icon_background' in step)" % bg)


if __name__ == "__main__":
    main()
