"""Blender implementation of the cherry sunburst guitar. Called by prs.py."""

from math import cos, sin, pi
from pathlib import Path
import os
import random
import sys
import bpy
import numpy as np

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here))
import shapes as s  # noqa: E402
from geometry import Surface, skin, plane, lift, plate, box, circle, lathe, cyl, tube, batches, tmpdir  # noqa: E402
from prs import BODY, HEAD, TRUSS, PEG_X, PEG_Y, SWITCH, KNOBS, PICKUPS, L, END, RADIUS, SLOPE  # noqa: E402

bpy.ops.wm.read_factory_settings(use_empty=True)
rng = random.Random(585)
top = Surface("Dark cherry sunburst", "burst", maps=True)
wood = Surface("Honduran mahogany", (88, 27, 11), 0.25)
neckwood = Surface("East Indian rosewood", (76, 34, 21), 0.32)
binding = Surface("Natural maple edge", (188, 120, 67), 0.29)
cream = Surface("Ivory rings", (248, 234, 199), 0.31)
board = Surface("Brazilian rosewood and shell", "birds", maps=True)
head = Surface("Rosewood head veneer", "veneer", 0.236)
rod = Surface("McCarty nameplate", "truss", 0.24)
black = Surface("Underlay", (20, 15, 12), 0.65)
steel = Surface("Stainless frets", (224, 219, 209), 0.21, 0.83)
wire = Surface("Nickel strings", (224, 214, 188), 0.29, 0.67)
chrome = Surface("Chrome plating", (235, 233, 223), 0.118, 0.91)
nickel = Surface("Nickel covers", (222, 218, 208), 0.105, 0.95)
gold = Surface("Brass", (230, 177, 91), 0.22, 0.8)
pearl = Surface("Keystone pearl", (242, 232, 206), 0.26, 0.09)
pot = Surface("Control labels", "pots", 0.24, 0.32)
center = Surface("Dark resin", (79, 34, 7), 0.2, 0.14)
amber = Surface("Amber", (180, 93, 20), 0.12, 0.18)
amber.mat.surface_render_method = "BLENDED"
amber.mat.node_tree.nodes.get("Principled BSDF").inputs["Alpha"].default_value = 0.41
cap = np.load(tmpdir / "prs.npz")


def screw(x, y, z, r, mat=chrome, cross=False):
    a = rng.uniform(0, pi)
    cyl(black, x, y, z - 0.08, r + 0.29, 0.13)
    lathe(mat, x, y, [(z, r), (z + 0.41, r), (z + 0.73, r * 0.84)], 16, base=False)
    for i in range(1 + int(cross)):
        plate(
            black,
            s.rounded(x, y, r * 1.55, r * 0.27, 0.09, a + i * pi / 2, 2),
            z + 0.712,
            z + 0.76 + i * 0.012,
            0.01,
        )


def body():
    top.add(cap["xyz"], cap["faces"])
    skin(
        wood,
        [lift(s.inset(BODY, 4), -61), lift(s.inset(BODY, 1), -60), lift(BODY, -57), lift(BODY, -21)],
    )
    plane(wood, lift(s.inset(BODY, 4), -61), True)
    skin(
        binding,
        [
            lift(BODY, -21),
            lift(BODY, -15.4),
            lift(s.inset(BODY, 0.36), -14.77),
            lift(s.inset(BODY, 1.45), -14.4),
        ],
    )
    for x, y, d in ((784, 0, 1), (355, -97, -1)):
        p = np.array([x, y, -35])
        v = np.array([d, 0, 0])
        for start, end, r, m in [
            (-7, 1, 6.4, black),
            (1, 3, 5.6, chrome),
            (3, 8, 3.7, nickel),
            (8, 10, 6.2, chrome),
        ]:
            tube(m, p + start * v, p + end * v, r, 20)


def arc(y):
    return -y * y / (2 * RADIUS)


def neck():
    runs = np.linspace(0, END, 25)

    def half(x):
        return s.board_width(x, L) / 2

    for sign in (-1, 1):
        edge = np.array([[x, sign * half(x), arc(half(x))] for x in runs[::-sign]])
        skin(
            cream,
            [
                edge - [0, 0, 4.82],
                edge - [0, 0, 0.65],
                edge + [0, -0.34 * sign, 0],
                edge + [0, -1.55 * sign, 0.16],
            ],
            False,
        )
    rings = []
    for x in runs[::-1]:
        y = np.linspace(-half(x) + 1.55, half(x) - 1.55, 25)
        rings.append(np.stack([np.full_like(y, x), y, arc(y)], 1))
    skin(board, rings, False)
    plane(cream, np.vstack([rings[0], [END, half(END), -7], [END, -half(END), -7]])[::-1])
    rings = []
    for x in np.r_[-5.0, runs]:
        a = np.linspace(pi, 2 * pi, 24)
        depth = 16 + x / 109 + np.clip((x - 359) / 74, 0, 1) * 9
        rings.append(
            np.stack([np.full_like(a, x), half(x) * np.cos(a), arc(half(x)) - 4.82 + depth * np.sin(a)], 1)
        )
    skin(neckwood, rings, False)
    for i in range(1, 25):
        x = s.fret(L, i)
        w = half(x) - 0.5
        rings = []
        for y in [
            -w,
            -w + 0.74,
            -w * 0.77,
            -w * 0.5,
            -w * 0.26,
            0,
            w * 0.26,
            w * 0.5,
            w * 0.77,
            w - 0.74,
            w,
        ]:
            t = np.linspace(pi, 0, 11)
            z = arc(y) - 0.08 + (1.13 - 0.47 * (abs(y) == w)) * np.sin(t)
            rings.append(np.stack([x + 1.16 * np.cos(t), np.full_like(t, y), z], 1))
        skin(steel, rings, False)
        plane(chrome, rings[0], True)
        plane(chrome, rings[-1])
        if i in (3, 5, 7, 9, 12, 15, 17, 19, 21, 24):
            for d in (-2.3, 2.3) if i % 12 == 0 else (0,):
                m = (x + s.fret(L, i - 1)) / 2 + d
                tube(black, [m, -half(m) + 0.1, -3.9], [m, -half(m) - 0.04, -3.9], 1, 12)
    box(cream, -2.4, 0, -5.7, 4.82, 42.5, 7.32, 0.61, 0.47)
    for j in range(6):
        box(black, -2.4, (2.5 - j) * 7, 1.57, 4.7, 0.38 + j * 0.18, 0.06, 0.07, 0.014, n=2)


def peghead():
    plate(head, HEAD, -15.6, -0.6, 0.63, SLOPE, neckwood)
    plate(rod, TRUSS, -0.6, 0.55, 0.38, SLOPE, black)
    screw(-46.0, 0, 0.55 - 46.0 * SLOPE, 1.8, gold, True)
    for sign in [-1, 1]:
        for i, (x, v) in enumerate(zip(PEG_X, PEG_Y)):
            y, h = v * sign, x * SLOPE - 0.6
            lathe(chrome, x, y, [(h - 1.27, 5.5), (h + 0.28, 5.5), (h + 1.57, 4.3), (h + 1.78, 3.67)], 24)
            cyl(black, x, y, h + 1.74, 3.66, 0.17)
            lathe(
                nickel,
                x,
                y,
                [
                    (h + 1.86, 3.1),
                    (h + 7.78, 2.89),
                    (h + 9.42, 3.18),
                    (h + 9.86, 2.78),
                    (h + 10.4, 1.8),
                    (h + 10.65, 0.37),
                ],
                22,
            )
            gauge = 0.15 + 0.048 * i if sign > 0 else 0.59 - 0.12 * i
            for j in range(2 + i // 2):
                cyl(wire, x, y, h + 3.27 + j * (gauge + 0.31), 3.27 + gauge, gauge + 0.26, 24, 0.18)
            tube(wire, [x, y - sign * 3.41, h + 5.7], [-4.8, (17.5 - i * 7) * sign, 1.69], gauge, 8)
            tube(wire, [x, y, h + 6.4], [x + 2 * cos(i + 0.57), y + sign * 4.76, h + 7.2], gauge, 7)
            # Offset buttons on angled independent shafts. Shorter head-end
            # shaft spacing follows the taper of the veneer.
            p = np.array([x + 1.8, y, h - 15.87])
            axis = np.array([0.0, sign, 0.0])
            reach = (40.8, 41.3, 41.6)[i]
            box(nickel, x, y, h - 23.9, 19.0, 15.0, 9.0, 3.0, 0.6)
            tube(nickel, p, p + axis * 28, 2.48, 14)
            tube(chrome, p + axis * 12, p + axis * 21.7, 3.44, 18)
            tube(steel, p + axis * 21.5, p + axis * 23.0, 3.91, 18)
            tube(chrome, p + axis * 23.0, p + axis * 25.4, 3.18, 16)
            u = np.cross(axis, [0, 0, 1])
            angle = (0.05, 0.97, 0.18)[i] * sign + 0.06 * sign
            u = u * cos(angle) + [0, 0, sin(angle)]
            w = np.cross(axis, u)
            t = np.linspace(0, 2 * pi, 22, endpoint=False)[:, None]
            rings = []
            for a, b, d in [
                (20, 4.1, 2.3),
                (21.6, 5.5, 3.1),
                (25, 5.97, 3.3),
                (31.5, 8.72, 3.76),
                (35.3, 8.9, 3.8),
                (36, 8.3, 3.2),
            ]:
                tip = 1.78 * np.cos(t) ** 4 if a > 30 else 0
                rings.append(p + axis * (a + tip + reach - 37.0) + b * u * np.cos(t) + d * w * np.sin(t))
            skin(pearl, rings)
            plane(pearl, rings[0], True)
            plane(pearl, rings[-1])


def dome(mat, x, y, w, h, r, z, bend, tilt=0):
    rings = []
    for inset, dz in [
        (0, -3.7),
        (0, -bend - 0.7),
        (0.28, -bend - 0.23),
        (0.95, -bend),
        (1.94, -bend * 0.67),
        (3.0, -bend * 0.38),
        (4.0, 0),
    ]:
        p = s.rounded(x, y, w - 2 * inset, h - 2 * inset, max(0.3, r - inset), tilt, n=8)
        rings.append(lift(p, z + dz))
    skin(mat, rings)
    plane(mat, rings[-1])


def pickups():
    for x in PICKUPS:
        box(black, x, 0, -14.8, 45.8, 89.1, 13.8, 4.6, 0.52)
        box(cream, x, 0, -10.2, 45.5, 88.5, 10.41, 4.6, 1.15)
        box(black, x, 0, 0.19, 40.6, 74.0, 0.25, 4.8)
        dome(nickel, x, 0, 39.0, 72.6, 4.5, 1.49, 0.43)
        for y in [-39.9, 39.9]:
            for d in [-18.7, 18.7]:
                screw(x + d, y, 0.21, 1.89, chrome, True)
            screw(x, y, 0.21, 2.25, gold)
        for i in range(6):
            screw(
                x + (-9.6 if x < 540 else 9.6),
                (i - 2.5) * (9.76 if x < 540 else 10.2),
                1.49,
                2.41,
                gold,
            )


def bridge():
    # One-piece stop tailpiece with six offset, raised string witnesses.
    angle = 0.058
    box(nickel, L + 2.0, 0, -6.8, 22.7, 99.0, 7.65, 10.0, 1.3, angle, n=8)
    dome(chrome, L + 2.0, 0, 22.0, 75.0, 5.0, 1.83, 1.47, angle)
    for y in [-41.6, 41.6]:
        x = L + 0.75 - angle * y
        cyl(black, x, y, -8.5, 8.74, 9.93, 30, 0.67)
        cyl(gold, x, y, 1.31, 8.2, 1.8, 32, 0.61)
        screw(x, y, 3.07, 6.75, nickel)
    for n in range(6):
        y = (n - 2.5) * 10.4
        a = (1.0, 0.25, -0.82, 1, 0.21, -0.76)[n]
        box(chrome, L + a, y, 1.72, 6.9, 9.56, 2.14, 1.39, 0.72, angle)
        tube(wire, [L, y, 4], [L + 8.0 - angle * y, y, 1.52], 0.61 - n * 0.095, 8)
        tube(wire, [L + 8.0 - angle * y, y, 1.52], [L + 13.0 - angle * y, y, -0.33], 0.61 - n * 0.095, 8)
        tube(wire, [L + 13.0 - angle * y, y, -0.33], [L + 13.0 - angle * y, y, -3.4], 0.61 - n * 0.095, 8)


def controls():
    x, y = SWITCH
    h = cap["controls"][2]
    cyl(gold, x, y, h - 0.71, 8.03, 3.1, 12, 0.38)
    cyl(steel, x, y, h + 2.2, 6.3, 1.42, 10, 0.44)
    cyl(black, x, y, h + 3.58, 4.76, 0.56)
    tube(chrome, [x, y, h + 2.6], [x + 3.6, y, h + 10], 2.44)
    rings = [
        lift(circle(x + dx, y, r, 22), h + z)
        for dx, z, r in [
            (2.0, 8.0, 3.3),
            (3.3, 10.0, 4.1),
            (5.2, 15.6, 4.0),
            (5.9, 17.0, 3.4),
            (6.3, 18.0, 2.2),
            (6.5, 18.34, 0.8),
        ]
    ]
    skin(cream, rings)
    plane(cream, rings[-1])
    for (x, y), h in zip(KNOBS, cap["controls"]):
        cyl(black, x, y, h - 0.82, 10.6, 4.8, 22)
        lathe(pot, x, y, [(h + 2.9, 12.86), (h + 4.8, 13.76), (h + 5.24, 13.5), (h + 7.0, 9.85)], 40)
        lathe(center, x, y, [(h + 6.89, 8.2), (h + 11.0, 7.2), (h + 11.9, 4.1)], 32)
        lathe(gold, x, y, [(h + 11.0, 4.2), (h + 12.1, 3.98), (h + 13.0, 3.3)], 32)
        box(black, x, y, h + 12.98, 5.18, 0.69, 0.061, 0.18, 0.02, 0.7 * y)
        for k in range(28):
            a = k * pi / 14.0
            v = np.array([cos(a), sin(a), 0.0])
            tube(gold, [x, y, h + 7.21] + 8.4 * v, [x, y, h + 11.4] + 7.54 * v, 0.17, 5)
        lathe(
            amber,
            x,
            y,
            [
                (h + 6.61, 9.99),
                (h + 8.82, 9.42),
                (h + 13.82, 8.92),
                (h + 14.36, 8.51),
                (h + 14.77, 7.67),
                (h + 14.45, 5.83),
                (h + 14.33, 1.9),
            ],
            40,
            base=False,
        )


body()
neck()
peghead()
pickups()
bridge()
controls()
for batch in batches:
    batch.realize()
out = here.parents[1] / "site" / "guitar" / "models"
out.mkdir(parents=True, exist_ok=True)
bpy.ops.export_scene.gltf(
    filepath=str(out / "prs.glb"),
    export_format="GLB",
    export_animations=False,
    export_yup=False,
    export_image_format="JPEG",
    export_jpeg_quality=91,
)

if os.getenv("GUITAR_BLEND_DIR"):
    strings = Surface("Open strings (preview)", (225, 221, 209), 0.28, 0.68)
    for i, d in enumerate((0.31, 0.39, 0.49, 0.68, 0.92, 1.17)):
        tube(strings, [0, (2.5 - i) * 7, 1.7], [L, (2.5 - i) * 10.4, 4], d / 2, 12)
    strings.realize()
    bpy.context.scene.unit_settings.system = "METRIC"
    bpy.context.scene.unit_settings.scale_length = 0.001
    for area in bpy.context.screen.areas:
        if area.type == "VIEW_3D":
            view = area.spaces.active
            view.clip_end = 5000
            view.region_3d.view_distance = 920
            view.region_3d.view_location = (323, 0, 0)
            view.region_3d.view_rotation = (1, 0, 0, 0)
            view.region_3d.view_perspective = "ORTHO"
            view.overlay.show_overlays = False
            view.shading.type = "MATERIAL"
    bpy.ops.file.pack_all()
    target = Path(os.environ["GUITAR_BLEND_DIR"])
    target.mkdir(parents=True, exist_ok=True)
    bpy.context.preferences.filepaths.save_version = 0
    bpy.ops.wm.save_as_mainfile(filepath=str(target / "PRS.blend"), compress=True)
