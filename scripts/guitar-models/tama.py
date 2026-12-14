"""Build the Starclassic player-view kit. Run with Python, numpy, Pillow, Blender 5.2."""

from pathlib import Path
from tempfile import TemporaryDirectory
import os
import subprocess

import numpy as np
from PIL import Image, ImageDraw, ImageFont

rng = np.random.default_rng(1980)
folder = Path(__file__).resolve().parent


def put(im, x, y, text, size, colour, style="arialbd.ttf"):
    try:
        font = ImageFont.truetype(style, size)
    except OSError:
        font = ImageFont.truetype("DejaVuSans-Bold.ttf", size)
    ImageDraw.Draw(im).text((x, y), text, font=font, anchor="mm", fill=colour)


def noise(w, h, size):
    src = Image.fromarray(rng.standard_normal((h, w)).astype(np.float32))
    return np.asarray(src.resize(size, Image.Resampling.BICUBIC))


def photo(rgb):
    return Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8))


def wordmark(im, x, y, width, colour):
    # Use a sloped slab serif silhouette so the stamp remains readable
    # even when the drummer sees it at a steep angle over the far hoop.
    d = ImageDraw.Draw(im)
    s = width / 221

    def path(points):
        d.polygon([(x + (u + (25 - v) * 0.16) * s, y + v * s) for u, v in points], fill=colour)

    path(
        [
            (4, 0),
            (54, 0),
            (54, 14),
            (52, 14),
            (47, 3),
            (37, 3),
            (37, 48),
            (42, 50),
            (42, 51),
            (14, 51),
            (14, 50),
            (20, 48),
            (20, 3),
            (11, 3),
            (5, 14),
            (4, 14),
        ]
    )
    for u in [43, 165]:
        path(
            [
                (u, 51),
                (u + 6, 47),
                (u + 25, 0),
                (u + 35, 0),
                (u + 52, 48),
                (u + 57, 51),
                (u + 30, 51),
                (u + 34, 48),
                (u + 23, 16),
                (u + 11, 48),
                (u + 16, 51),
            ]
        )
        path([(u + 14, 34), (u + 37, 34), (u + 37, 37), (u + 14, 37)])
    path(
        [
            (98, 51),
            (103, 47),
            (103, 3),
            (98, 0),
            (122, 0),
            (133, 29),
            (144, 0),
            (167, 0),
            (163, 3),
            (163, 48),
            (168, 51),
            (142, 51),
            (146, 48),
            (146, 9),
            (130, 51),
            (124, 51),
            (107, 10),
            (107, 47),
            (113, 51),
        ]
    )


def textures(tmp):
    # TAMA Ocean Blue Ripple. Follow the grain around the circumference,
    # with a deeper blue at the top and bottom bearing edges.
    s = (1536, 384)
    x, y = np.meshgrid(np.linspace(0, 1, s[0]), np.linspace(-1, 1, s[1]))
    grain = y + noise(9, 6, s) * 0.017 + np.sin(x * 39) * 0.012
    shade = 0.37 + 0.61 * np.cos(y * 1.49) + noise(3, 28, s) * 0.11
    stripes = np.maximum(0, np.sin(grain * 97 + noise(6, 31, s) * 0.56)) ** 16
    stripes *= 0.6 + noise(12, 22, s) * 0.6
    blue = np.array([27, 87, 158]) * shade[..., None] + np.array([47, 58, 78]) * stripes[..., None]
    photo(blue + (noise(24, 290, s) * 5 + noise(*s, s) * 4)[..., None]).save(tmp / "blue.jpg", quality=95)

    s = (768, 768)
    x, y = np.meshgrid(*[np.linspace(-1, 1, s[0])] * 2)
    radius = np.hypot(x, y)
    for name, base in [
        ("snare", [228, 228, 222]),
        ("toms", [137, 143, 147]),
        ("bass", [40, 42, 46]),
        ("batter", [99, 100, 101]),
    ]:
        coated = name == "snare"
        rim = np.clip((radius - 0.72) / 0.276, 0, 1)
        shade = (1 - rim**2 * (0.38 if coated else 0.72)) * (1.02 - x * 0.05 - y * 0.06)
        film = shade[..., None] * np.array(base)
        film += ((5 if coated else 2) * noise(*s, s))[..., None]
        if name == "toms":
            film += (8 * np.sin(x * 1.7 + y * 2.4) - 23 * np.exp(-(((radius - 0.899) / 0.005) ** 2)))[
                ..., None
            ]
            film += (16 * np.exp(-(((radius - 0.925) / 0.007) ** 2)))[..., None]
        im = photo(film)
        d = ImageDraw.Draw(im)
        if name == "bass":
            wordmark(im, 202, 94, 360, "#f1eee6")
            im = im.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
        elif name == "batter":
            d.ellipse((300, 259, 468, 427), fill="#191a1d", outline="#727579", width=4)
            d.ellipse((307, 266, 461, 420), outline="#44464c", width=2)
            put(im, 384, 394, "EVANS", 18, "#d7d8d6", "arialbi.ttf")
        elif coated:
            wordmark(im, 278, 78, 211, "#191b1e")
            put(im, 384, 145, "S T A R C L A S S I C", 13, "#171819")
        else:
            ink = "#212024"
            d.ellipse((314, 70, 454, 110), outline=ink, width=4)
            put(im, 384, 91, "EVANS", 25, ink, "arialbi.ttf")
            put(im, 384, 121, "G2 · CLEAR", 10, ink)
        im.save(tmp / (name + ".jpg"), quality=95)

    # Hammered bronze, turned grooves and two narrow anisotropic reflection bands.
    s = (1024, 1024)
    x, y = np.meshgrid(*[np.linspace(-1, 1, s[0])] * 2)
    r, a = np.hypot(x, y), np.arctan2(y, x)
    hammer = noise(178, 178, s).copy()
    for i in range(620):
        u, v = rng.integers(8, 1016, 2)
        xx, yy = np.meshgrid(np.arange(-8, 8), np.arange(-8, 8))
        hammer[u - 8 : u + 8, v - 8 : v + 8] += np.exp(-(xx * xx + yy * yy) / 34) * yy * 0.46
    rings = np.interp(r, np.linspace(0, 1.46, 480), rng.standard_normal(480))
    # Keep the lathe marks fine and the bronze even. Lighting supplies the
    # broad contrast, so the finish still reads as clean at phone scale.
    bands = 0.032 * np.cos(4 * a + 0.65) + 0.16 * np.cos(2 * a - 1.02) ** 22
    shade = (
        0.92
        + bands
        + 0.011 * np.clip(hammer, -2, 2)
        + 0.015 * rings
        + 0.034 * np.sin(r * 981 + 0.16 * hammer)
    )
    shade -= 0.055 * np.exp(-(((r - 0.235) / 0.023) ** 2)) + 0.16 * np.exp(-((r / 0.12) ** 2))
    shade += 0.012 * np.cos(r * 18)
    bronze = (
        np.maximum(shade, 0.79)[..., None] * np.array([223, 191, 129])
        + (43 * np.maximum(0, bands))[..., None]
    )
    cymbal = photo(bronze + (1.4 * noise(*s, s))[..., None])
    ink = "#211a15"
    put(cymbal, 498, 174, "K", 191, ink, "impact.ttf")
    put(cymbal, 510, 845, "Zildjian", 83, ink, "georgiaz.ttf")
    put(cymbal, 792, 549, "CUSTOM", 21, ink, "arialbi.ttf")
    put(cymbal, 792, 570, "D A R K", 14, ink)
    cymbal.save(tmp / "bronze.jpg", quality=95)
    stick = noise(72, 7, (128, 512))
    base = np.array([230, 183, 127]) + (stick * 6 + noise(128, 512, (128, 512)) * 4)[..., None]
    im = photo(base)
    label = Image.new("RGB", (122, 21), (228, 184, 129))
    put(label, 61, 10, "TAMA   5A", 17, "#372317", "arialbi.ttf")
    im.paste(label.transpose(Image.Transpose.ROTATE_90), (53, 254))
    im.save(tmp / "hickory.jpg", quality=96)


if __name__ == "__main__":
    default = "C:/Program Files/Blender Foundation/Blender 5.2/blender.exe" if os.name == "nt" else "blender"
    with TemporaryDirectory() as work:
        textures(Path(work))
        subprocess.run(
            [
                os.getenv("BLENDER", default),
                "-b",
                "--factory-startup",
                "--python-exit-code",
                "1",
                "--python",
                str(folder / "tama_geometry.py"),
                "--",
                work,
            ],
            check=True,
        )
