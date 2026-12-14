"""Player II Precision Bass in Birch Green. Run with the system Python."""

import os
import sys
from pathlib import Path
from math import pi, sin, cos
import numpy as np

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here))
import shapes as s  # noqa: E402

# The reference is Fender's 1500 x 421 product view, SKU 0140472565.
# Reverse both axes for the player's view. Calibrate X at the nut and saddles.
L = 864


def at(u, v):
    return (1203 - u) * L / 1118, (v - 212) * 0.785


def contour(*points):
    spans = [sum((at(x, y) for x, y in zip(p[::2], p[1::2])), ()) for p in points]
    return s.outline(*spans)


def grain(folder):
    from PIL import Image, ImageDraw, ImageFont
    from scipy.ndimage import gaussian_filter

    rng = np.random.default_rng(1951)
    for name, w, h in [("face", 1664, 742), ("board", 3000, 340)]:
        y, x = np.mgrid[:h, :w]

        def field(a, b):
            return gaussian_filter(rng.normal(size=(h, w)), (a, b)) * np.sqrt(a * b)

        warp = y + 1.6 * np.sin(0.004 * x + y * 0.053) + 2 * field(25, 120) + x * 0.014
        figure = 2.2 * field(2, 96) + 1.65 * field(0.68, 18) + 2.8 * field(13, 100)
        figure += 1.4 * np.sin(0.48 * warp) - 5.3 * np.cos(0.13 * warp) ** 12 + rng.normal(0, 2, (h, w))
        pixels = np.clip([248, 191, 112] + figure[:, :, None] * [0.96, 1.31, 1.45], 0, 255).astype("uint8")
        image = Image.fromarray(pixels)
        if name == "face":
            # Print under clear lacquer, laid out in the orientation of the product photograph.
            art = Image.new("RGBA", (1190, 236))
            draw = ImageDraw.Draw(art)
            for filename in [
                "C:/Windows/Fonts/brushsci.ttf",
                "C:/Windows/Fonts/segoescb.ttf",
                "DejaVuSans-Oblique.ttf",
            ]:
                try:
                    font = ImageFont.truetype(filename, 154)
                    break
                except OSError:
                    font = ImageFont.load_default()
            draw.text((4, 10), "Fender", font=font, fill="#cf9d58", stroke_width=4, stroke_fill="#2d1e0f")
            try:
                small = ImageFont.truetype("C:/Windows/Fonts/arialbd.ttf", 40)
            except OSError:
                small = ImageFont.load_default()
            draw.text(
                (int(draw.textlength("Fender", font=font)) + 52, 102),
                "PRECISION BASS®",
                font=small,
                fill="#322417",
            )
            art = art.rotate(7, expand=True, resample=Image.Resampling.BICUBIC).transpose(
                Image.Transpose.ROTATE_180
            )
            image.paste(art, (115, 1), art)
        image.save(folder / (name + ".jpg"), quality=95, subsampling=0)


def build():
    import bpy
    import geometry as geo
    from geometry import Surface, skin, plane, lift, plate, box, circle, lathe, cyl, tube

    bpy.ops.wm.read_factory_settings(use_empty=True)
    geo.tmpdir = Path(sys.argv[-1])
    s.RECT["board"] = (0, 610, -34, 34)
    s.RECT["face"] = (-235, 3, -54, 52)
    body = Surface("Birch Green", (197, 198, 137), 0.194, 0.025)
    plastic = Surface("Parchment", (248, 242, 225), 0.28)
    edge = Surface("Guard black ply", (41, 32, 26), 0.28)
    face = Surface("Satin maple", "face", 0.29)
    lacquer = Surface("Sealed maple", "board", 0.355)
    wood = Surface("Maple back", (233, 168, 94), 0.42)
    bone = Surface("Synthetic bone", (249, 238, 204), 0.42)
    black = Surface("Split coil covers", (25, 22, 22), 0.315)
    recess = Surface("Recesses", (14, 10, 7), 0.63)
    nickel = Surface("Nickel", (234, 228, 218), 0.22, 0.84)
    satin = Surface("Machined steel", (156, 151, 150), 0.34, 0.78)
    chrome = Surface("Mirror chrome", (241, 241, 238), 0.117, 0.93)
    wire = Surface("Roundwound", (218, 207, 185), 0.31, 0.7)

    def screw(x, y, z, r=2.35):
        cyl(recess, x, y, z - 0.1, r + 0.33, 0.18, 20)
        lathe(nickel, x, y, [(z, r), (z + 0.53, r), (z + 1.02, 0.72 * r)], 20)
        for j in range(2):
            box(recess, x, y, z + 0.96, 1.32 * r, 0.55, 0.12, 0.1, 0.04, x + y + j * pi / 2)

    # Radius varies across the bass-side forearm contour and the two unequal horns.
    silhouette = contour(
        (9, 212),
        (4, 83, 44, 4, 151, 0),
        (239, -1, 293, 65, 377, 63),
        (446, 65, 486, 25, 569, 28),
        (620, 29, 658, 46, 663, 76),
        (670, 102, 643, 105, 601, 110),
        (553, 115, 538, 132, 539, 153),
        (539, 167, 551, 173, 565, 175),
        (565, 246),
        (501, 252),
        (473, 252, 463, 262, 465, 282),
        (467, 315, 494, 318, 530, 326),
        (562, 334, 553, 373, 513, 386),
        (450, 408, 388, 353, 349, 359),
        (313, 363, 232, 427, 144, 421),
        (36, 416, 8, 358, 9, 212),
    )
    rings = []
    for z, r in [
        (-54, 10),
        (-53, 5.6),
        (-50, 2),
        (-46, 0.22),
        (-44, 0),
        (-21, 0),
        (-17, 0.75),
        (-13.7, 2.85),
        (-11.6, 6.3),
        (-11, 9),
        (-11, 12),
    ]:
        p = s.inset(silhouette, r)
        fall = np.maximum(0, (p[:, 0] - 0.5 * p[:, 1] - 865) / 100)
        rings.append(lift(p, z - np.minimum(9, fall**2 * 9) * np.clip((z + 40) / 20, 0, 1)))
    skin(body, rings)
    plane(body, rings[0], True)
    # Triangulate a nonplanar top with a fine grid through the forearm bevel.
    from mathutils import Vector
    from mathutils.geometry import delaunay_2d_cdt

    rim = rings[-1][:, :2]
    pts = [Vector(p) for p in rim]
    pts.extend(Vector((x, y)) for x in range(790, 918, 8) for y in range(-157, 115, 8))
    n = len(rim)
    vs, _, faces, *_ = delaunay_2d_cdt(pts, [], [list(range(n))], 1, 0.0002)
    xy = np.array(vs)
    fall = np.clip((xy[:, 0] - 0.5 * xy[:, 1] - 865) / 100, 0, 1)
    body.add(lift(xy, -11 - fall**2 * 9), faces)
    for u, v, sign in [(9, 212, 1), (663, 84, -1)]:
        x, y = at(u, v)
        for a, b, r, mat in [(0, 2, 6, black), (2, 6, 3, chrome), (6, 8, 5.8, nickel)]:
            tube(mat, (x + a * sign, y, -31), (x + b * sign, y, -31), r, 24)

    guard = contour(
        (210, 155),
        (210, 117, 252, 105, 299, 118),
        (337, 129, 367, 145, 439, 146),
        (482, 148, 494, 134, 511, 138),
        (531, 147, 505, 162, 503, 174),
        (436, 174),
        (424, 174, 424, 251, 437, 251),
        (450, 251),
        (433, 297, 467, 340, 507, 345),
        (516, 347, 539, 347, 519, 361),
        (481, 384, 432, 362, 388, 344),
        (311, 316, 261, 403, 151, 403),
        (102, 403, 73, 385, 49, 341),
        (39, 320, 47, 300, 68, 315),
        (107, 348, 211, 363, 211, 287),
        (210, 155),
    )
    for m, z in [(plastic, -11), (edge, -10.3), (plastic, -9.77)]:
        plate(m, guard, z, z + 0.8, 0.28)
    for u, v in [
        (240, 127),
        (371, 150),
        (509, 149),
        (434, 261),
        (442, 356),
        (511, 356),
        (307, 339),
        (207, 384),
        (102, 383),
        (54, 321),
        (158, 349),
        (220, 300),
        (221, 211),
    ]:
        screw(*at(u, v), -8.95, 2.05)

    # Rolled, radiused maple board; physical crowns and dot plugs, no wear mask.
    def arch(y):
        return -y * y / 482

    last = s.fret(L, 20) + 12.5

    def width(x):
        return 20.65 + 10.4 * x / last - 8 + np.sqrt(max(0, 64 - max(0, x - last + 8) ** 2))

    loops = []
    runs = np.r_[np.linspace(0, last - 8, 38), last - 8 + 8 * np.sin(np.linspace(0.14, pi / 2, 10))]
    for x in runs:
        w = width(x)
        a = np.linspace(pi, 2 * pi, 23)
        loops.append(
            np.stack(
                [np.full_like(a, x), w * np.cos(a), arch(w) - 4.6 + (17.5 + 6 * x / last) * np.sin(a)], 1
            )
        )
    skin(wood, loops, False)
    boards = []
    for x in runs[::-1]:
        w = width(x)
        ys = np.linspace(-w + 0.53, w - 0.53, 31)
        boards.append(
            np.vstack(
                [
                    (x, -w, arch(w) - 4.6),
                    (x, -w, arch(w) - 0.62),
                    np.c_[np.full_like(ys, x), ys, arch(ys)],
                    (x, w, arch(w) - 0.62),
                    (x, w, arch(w) - 4.6),
                ]
            )
        )
    skin(lacquer, boards, False)
    plane(wood, np.vstack([boards[0], loops[-1][::-1]]), True)
    for i in range(1, 21):
        x = s.fret(L, i)
        w = width(x) - 0.44
        a = np.linspace(pi, 0, 13)
        crowns = []
        for y in [-w, *np.linspace(-w + 0.7, w - 0.7, 15), w]:
            r = 1.19 if abs(y) < w else 0.74
            crowns.append(np.c_[x + 1.31 * np.cos(a), np.full_like(a, y), arch(y) - 0.06 + r * np.sin(a)])
        skin(nickel, crowns, False)
        plane(nickel, crowns[0], True)
        plane(nickel, crowns[-1])
        if i in [3, 5, 7, 9, 12, 15, 17, 19]:
            cx = (s.fret(L, i - 1) + x) / 2
            for dy in [-14, 14] if i == 12 else [0]:
                ring = circle(cx, dy, 3.16, 32)
                plane(black, lift(ring, arch(ring[:, 1]) + 0.052))
            tube(black, (cx, -w + 0.62, -4.4), (cx, -w - 0.45, -4.4), 1.15, 16)
    box(bone, -1.65, 0, -5, 3.45, 41.36, 6.51, 0.68, 0.32)

    head = contour(
        (1200, 185),
        (1233, 184, 1216, 142, 1246, 145),
        (1467, 188),
        (1515, 193, 1514, 270, 1460, 275),
        (1428, 280, 1424, 249, 1402, 249),
        (1340, 254, 1345, 273, 1266, 274),
        (1255, 237, 1233, 237, 1200, 238),
    )
    plate(face, head, -25, -9, 1.88, side=wood)
    box(wood, -12, 0, -22, 24, 41.8, 15, 4, 2.85)
    x, y = at(1226, 212)
    plate(recess, s.rounded(x, y, 21, 8, 3.95), -9, -6.88)
    x, y = at(1307, 225)
    cyl(satin, x, y, -9, 3.2, 7.9)
    lathe(chrome, x, y, [(-1.8, 5.9), (-0.7, 8.3), (0.7, 8.6), (1.1, 7.45), (1.3, 5.1)], 36)
    screw(x, y, 1.3)
    # The four clover ears sit on inclined shafts, behind tapered slotted posts.
    for i, (u, v) in enumerate([(1438, 220), (1376, 207), (1315, 195), (1255, 183)]):
        x, y = at(u, v)
        cyl(satin, x, y, -9, 11.2, 1.25, 36, 0.29)
        lathe(chrome, x, y, [(-8, 10.5), (-5, 10.5), (-4.15, 8.3), (-4, 6.75), (4.1, 6.59), (5, 6.3)], 36)
        box(recess, x, y, 4.96, 12.72, 1.7, 0.12, 0.35, 0.04, i * 0.65 + 0.22)
        tube(chrome, (x, y, -28), (x - 7, y - 45, -28), 3.54, 18)
        rot = np.array([[cos(0.18), sin(0.18)], [-sin(0.18), cos(0.18)]])
        key = s.outline(
            (-4, 0),
            (-4, -6, -21, -4, -20, -16),
            (-20, -24, -15, -27, -9, -26),
            (-6, -33, 6, -33, 9, -26),
            (16, -28, 20, -23, 20, -16),
            (21, -5, 4, -6, 4, 0),
        )
        plate(chrome, key @ rot + [x - 6, y - 32], -30, -25, 1.6)
        cyl(satin, x, y, -32, 12.3, 7, 30, 1.2)
        yy = (1.5 - i) * 11
        tube(wire, (-3, yy, 1.7), (x, y + 6.4, 0.11), 0.55 + 0.21 * i)
        for z in [-2.6, -1.25, 0]:
            theta = np.linspace(0, 2 * pi, 26)
            arc = np.c_[x + 6.55 * np.cos(theta), y + 6.55 * np.sin(theta), z + theta * 0.197]
            for a, b in zip(arc, arc[1:]):
                tube(wire, a, b, 0.66, 6)

    # Staggered split single coil and eight paired magnet poles.
    for u, v in [(286, 189), (251, 236)]:
        x, y = at(u, v)
        box(recess, x, y, -11, 30.7, 58.2, 2.25, 2.65)
        box(black, x, y, -9, 28.6, 56.3, 9.33, 2.15, 1.03)
        for sign in [-1, 1]:
            cyl(black, x, y + sign * 27.9, -9, 6.4, 7.4, 30, 1.1)
            screw(x, y + sign * 29, -1.61, 2.83)
        for dy in [-14.33, -4.52, 4.52, 14.33]:
            cyl(recess, x, y + dy, 0.31, 2.99, 0.12, 22)
            cyl(satin, x, y + dy, 0.39, 2.55, 0.68, 24, 0.2)
    for u, v in [(124, 373), (193, 364)]:
        x, y = at(u, v)
        cyl(recess, x, y, -8.99, 10.56, 0.81, 36)
        lathe(
            chrome,
            x,
            y,
            [
                (-8.2, 8.2),
                (-7.5, 9.6),
                (-6.5, 9.6),
                (-6, 9.2),
                (5, 9.2),
                (5.6, 9.55),
                (6.6, 9.55),
                (7.14, 8.9),
                (7.21, 7.5),
            ],
            48,
        )
        for i in range(60):
            a = i * pi / 30
            tube(
                nickel,
                (x + 9.28 * cos(a), y + 9.28 * sin(a), -6.5),
                (x + 9.28 * cos(a), y + 9.28 * sin(a), 5.55),
                0.232,
                5,
            )
        cyl(nickel, x, y, 7.15, 7.2, 0.1, 40)
    x, y = at(69, 340)
    cyl(chrome, x, y, -9, 9.0, 1.5, 28, 0.32)
    cyl(nickel, x, y, -7.5, 7.7, 3.8, 6, 0.38)
    cyl(chrome, x, y, -3.7, 5.45, 1, 28, 0.2)
    cyl(recess, x, y, -2.73, 3.83, 0.18, 28)
    # Folded bridge plate, individual intonation screws, springs and string anchors.
    box(chrome, 873, 0, -11, 45, 80, 2.64, 2.25, 0.74)
    box(chrome, 892, 0, -9, 4.6, 80, 14.2, 1.2, 0.84)
    for j in range(5):
        screw(886, (j - 2) * 17.9, -8.26)
    for i in range(4):
        y = (1.5 - i) * 19
        tube(nickel, (860, y, -3.35), (893, y, -3.35), 1.3)
        for dx in range(872, 888, 2):
            tube(satin, (dx, y, -3.35), (dx + 1.23, y, -3.35), 3.11, 16)
        for sign in [-1, 1]:
            tube(chrome, (864, y + sign * 0.8, -2.37), (864, y + sign * 8.73, -2.37), 5.97, 28)
            cyl(recess, 864, y + sign * 6.23, 3.28, 1.95, 0.36, 12)
            cyl(satin, 864, y + sign * 6.23, 3.48, 1.66, 0.49, 10)
            cyl(recess, 864, y + sign * 6.23, 3.91, 0.96, 0.13, 6)
        tube(wire, (864, y, 4), (893, y, 0.97), 0.59 + 0.235 * i, 12)
        tube(nickel, (892, y, -3.3), (896, y, -3.3), 3.41, 16)

    for batch in geo.batches:
        batch.realize()
    output = here.parents[1] / "site/guitar/models/bass.glb"
    bpy.ops.export_scene.gltf(
        filepath=str(output),
        export_format="GLB",
        export_animations=False,
        export_yup=False,
        export_image_format="JPEG",
        export_jpeg_quality=94,
    )
    if os.getenv("GUITAR_BLEND_DIR"):
        straight = Surface("Open strings (preview)", (227, 221, 210), 0.32, 0.68)
        for i, r in enumerate([0.57, 0.825, 1.08, 1.33]):
            tube(straight, (0, (1.5 - i) * 11, 1.7), (L, (1.5 - i) * 19, 4), r, 16)
        straight.realize()
        bpy.context.scene.unit_settings.scale_length = 0.001
        for area in bpy.context.screen.areas:
            if area.type == "VIEW_3D":
                view = area.spaces.active
                view.clip_end = 6000
                view.overlay.show_overlays = False
                view.region_3d.view_distance = 1110
                view.region_3d.view_location = (345, 0, 0)
                view.region_3d.view_rotation = (1, 0, 0, 0)
                view.region_3d.view_perspective = "ORTHO"
                view.shading.type = "MATERIAL"
        bpy.ops.file.pack_all()
        Path(os.environ["GUITAR_BLEND_DIR"]).mkdir(parents=True, exist_ok=True)
        bpy.context.preferences.filepaths.save_version = 0
        bpy.ops.wm.save_as_mainfile(
            filepath=str(Path(os.environ["GUITAR_BLEND_DIR"]) / "Precision.blend"), compress=True
        )


if __name__ == "__main__":
    if "--" in sys.argv:
        build()
    else:
        from tempfile import TemporaryDirectory
        import subprocess

        blender = os.getenv(
            "BLENDER",
            r"C:\Program Files\Blender Foundation\Blender 5.2\blender.exe" if os.name == "nt" else "blender",
        )
        with TemporaryDirectory() as folder:
            grain(Path(folder))
            subprocess.run(
                [
                    blender,
                    "-b",
                    "--factory-startup",
                    "--python-exit-code",
                    "1",
                    "-P",
                    str(Path(__file__).resolve()),
                    "--",
                    folder,
                ],
                check=True,
            )
