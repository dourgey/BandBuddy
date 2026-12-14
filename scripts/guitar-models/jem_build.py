"""Blender geometry for a clean White JEM7VP. Run through jem.py."""

from pathlib import Path
import sys
import os
import math
import numpy as np
import bpy

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here))
from geometry import Surface, skin, lift, plane, plate, box, lathe, cyl, tube, batches, tmpdir  # noqa: E402
from jem import X, Y, body, grip, guard, head, cover, pots, screws  # noqa: E402
import shapes as s  # noqa: E402

bpy.ops.wm.read_factory_settings(use_empty=True)
rng = np.random.default_rng(1987)
lacquer = Surface("WH gloss", "shade", 0.24)
white = Surface("Alder edge", (236, 240, 243), 0.24)
plastic = Surface("Ivory bobbins", (244, 241, 234), 0.33)
pearl = Surface("Pearloid", "pearl", 0.29, 0.03)
ebony = Surface("Tree of Life", "vine", 0.46)
edge = Surface("Ebony", (24, 22, 20), 0.42)
gold = Surface("Bright gold", (250, 185, 82), 0.195, 0.79)
brass = Surface("Satin gold", (209, 146, 54), 0.285, 0.65)
steel = Surface("Nickel silver", (227, 225, 218), 0.235, 0.78)
black = Surface("Black oxide", (36, 33, 30), 0.39, 0.46)
cavity = Surface("Rout", (18, 16, 15), 0.81)
maple = Surface("Wizard maple", (221, 178, 121), 0.36)
serial = Surface("Premium silkscreen", "serial", 0.30)
dials = Surface("Dial lettering", "dials", 0.34)
dot = Surface("Side dots", (247, 244, 225), 0.4)
pi, sin, cos = math.pi, math.sin, math.cos
L = 648


def screw(x, y, z, r=2.68, metal=gold, socket=False):
    cyl(cavity, x, y, z - 0.05, r + 0.22, 0.14)
    lathe(metal, x, y, [(z, r), (z + 0.42, r), (z + 1.01, r * 0.74), (z + 1.17, r * 0.42)], 16, base=False)
    angle = rng.uniform(0, pi)
    if socket:
        cyl(cavity, x, y, z + 1.14, r * 0.5, 0.11, 6, 0, angle)
    else:
        for k in range(2):
            box(
                cavity,
                x,
                y,
                z + 1.13,
                1.36 * r,
                0.24 * r,
                0.065 + 0.022 * k,
                0.12,
                0.0,
                angle + k * pi / 2,
                2,
            )


def alder():
    # Rolled edges around the perimeter and the actual through-grip. A tilted
    # forearm plane intersects the painted face with a narrow softened ridge.
    def top(p):
        x, y = p.T
        d = (x - 645) * 0.71 - y - 147
        return -10.5 - 0.091 * (d + np.sqrt(d * d + 10))

    def back(p):
        x, y = p.T
        return -55.5 + 16 * np.clip((-y - 74) / 59, 0, 1) * np.exp(-(((x - 530) / 102) ** 2))

    def side(shape, r, front, rear):
        loops = []
        for angle in np.linspace(pi / 2, 0, 5):
            q = s.inset(shape, r * (1 - cos(angle)))
            loops.append(lift(q, rear(q) + r * (1 - sin(angle))))
        for angle in np.linspace(0, pi / 2, 5):
            q = s.inset(shape, r * (1 - cos(angle)))
            loops.append(lift(q, front(q) - r * (1 - sin(angle))))
        skin(white, loops)

    side(body, 1.65, top, back)
    side(grip, 3.24, top, back)
    data = np.load(tmpdir / "surface.npz")
    uv, faces = data["uv"], data["faces"]
    lacquer.add(lift(uv, top(uv)), faces)
    white.add(lift(uv, back(uv)), faces[:, ::-1])
    for a, b in [(X(115), 0), (X(1203), Y(180))]:
        v = 1 if a > 600 else -1
        for i, j, r, mat in [
            (-5, 0, 6, cavity),
            (-2, 2, 5.45, gold),
            (2, 5, 3.25, brass),
            (5, 6.1, 6.2, gold),
        ]:
            tube(mat, [a + i * v, b, -32], [a + j * v, b, -32], r, 18)
    plate(pearl, guard, -10.57, -8.06, 0.73, side=edge)
    for u, v in screws:
        screw(X(u), Y(v), -8.06)
    # Back cover plates and a slim ebony center seam around each cavity.
    for x, y, w, h in [(581, 0, 145, 86), (621, 80, 112, 40)]:
        box(black, x, y, -56.45, w, h, 1.4, 9)
        for i in (-1, 1):
            for j in (-1, 1):
                cyl(brass, x + i * (w / 2 - 7), y + j * (h / 2 - 7), -56.76, 2, 0.4)


def neck():
    end = X(814)

    def width(x):
        return (43 + 15 * x / 486) * 0.5

    def arc(y):
        return -y * y / 800

    runs = np.linspace(0, end, 21)
    rows = []
    for x in runs[::-1]:
        y = np.linspace(-width(x) + 0.38, width(x) - 0.38, 23)
        rows.append(np.c_[np.full_like(y, x), y, arc(y)])
    skin(ebony, rows, False)
    for side in (-1, 1):
        points = np.array([[x, side * width(x), arc(width(x))] for x in runs])
        if side > 0:
            points = points[::-1]
        skin(edge, [points - [0, 0, 5.3], points - [0, 0, 0.38], points - [0, 0.38 * side, 0]], False)
    loops = []
    for x in (-18, -5, 0, 38, 90, 170, 240, 325, 365, 385, 400, 412, 436, end):
        a = np.linspace(pi, 2 * pi, 28)
        d = 12.5 + np.clip((x - 36) / 144, 0, 2) + np.clip((x - 364) / 56, 0, 1) * 8
        loops.append(np.stack([x + 0 * a, width(x) * np.cos(a), arc(width(x)) - 5.3 + d * np.sin(a)], 1))
    skin(maple, loops, False)
    plane(edge, np.vstack([rows[0], loops[-1][::-1]])[::-1])
    for i in range(1, 25):
        x = s.fret(L, i)
        half = width(x) - 0.3
        crowns = []
        for y in [
            -half,
            -half + 0.72,
            -half * 0.75,
            -half * 0.5,
            -half * 0.25,
            0,
            half * 0.25,
            half * 0.5,
            half * 0.75,
            half - 0.72,
            half,
        ]:
            trim = 0.52 if abs(y) == half else 0
            a = np.linspace(pi, 0, 9)
            crowns.append(
                np.c_[x + 1.28 * np.cos(a), np.full_like(a, y), arc(y) - 0.065 + (1.19 - trim) * np.sin(a)]
            )
        skin(steel, crowns, False)
        plane(steel, crowns[0], True)
        plane(steel, crowns[-1])
        if i in (3, 5, 7, 9, 12, 15, 17, 19, 21, 24):
            mid = (x + s.fret(L, i - 1)) * 0.5
            for p in [mid - 2.75, mid + 2.75] if i % 12 == 0 else [mid]:
                tube(dot, [p, -width(p) + 0.15, -3.45], [p, -width(p) - 0.12, -3.45], 0.93, 9)


def peghead():
    # Headstock pitch is separate from the six tilted machine shafts.
    slope = 0.215

    def height(x):
        return -3.8 + x * slope

    plate(serial, head, -18.5, -3.8, 0.85, slope, white)
    plate(white, cover, -3.9, -2.75, 0.5, slope)
    for u, v in [(2107, 398), (2107, 470), (2173, 449)]:
        x, y = X(u), Y(v)
        screw(x, y, height(x) + 1.06, 1.63)
    box(brass, -7.85, 0, -6.2, 15.7, 42.65, 7.5, 0.8)
    for x in (-14.5, -1.2):
        box(gold, x, 0, 0.7, 2.3, 42.3, 1.14, 0.4)
    for y in (-14, 0, 14):
        box(gold, -7.9, y, 1.6, 11.35, 13.68, 2.9, 1, 0.52)
        screw(-7.9, y, 4.46, 3.65, black, True)
    box(gold, X(2092), 0, -10, 4.15, 44, 7.65, 0.68)
    for y in (-15.5, 15.5):
        screw(X(2092), y, -2.38, 2.03)
    for i in range(6):
        x, y = X(2157 + 52.5 * i), Y(383 + 16.8 * i)
        z = height(x)
        cyl(brass, x, y, z - 1.7, 6.65, 2.8, 26, 0.45)
        cyl(gold, x, y, z + 0.7, 5.63, 2.9, 6, 0.49, pi / 6)
        lathe(
            gold,
            x,
            y,
            [
                (z + 3.55, 4.32),
                (z + 4.1, 3.55),
                (z + 4.58, 2.9),
                (z + 8.75, 2.92),
                (z + 9.6, 3.48),
                (z + 10.42, 3.16),
                (z + 11.15, 1.42),
            ],
            20,
        )
        tube(steel, [0, (i - 2.5) * 7, 1.65], [X(2092), (i - 2.5) * 7, -4.2], 0.51 - 0.076 * i, 8)
        tube(steel, [X(2092), (i - 2.5) * 7, -4.2], [x, y + 1.6, z + 6.4], 0.51 - 0.076 * i, 8)
        box(gold, x, y, z - 21.25, 14, 17, 8, 5, 0.71, -0.31)
        v = np.array([0.302, -0.953, 0])
        b = np.array([x, y, z - 17.5])
        tube(brass, b, b + v * 21, 1.81)
        tube(gold, b + v * 9, b + v * 17.9, 3.75)
        tilt = [-0.31, 0.13, 0.22, -0.18, 0.42, -0.32][i]
        across = np.array([0.953, 0.302, 0]) * cos(tilt) + np.array([0, 0, sin(tilt)])
        other = np.cross(v, across)
        loops = []
        for d, w, h in [
            (15.5, 4, 2),
            (16, 7.25, 2.9),
            (18.2, 9.2, 3.6),
            (23, 9.6, 3.85),
            (25.4, 8.55, 3.0),
            (26.1, 6, 2.4),
            (26.3, 2, 1.4),
        ]:
            a = np.arange(14) * 2 * pi / 14
            loops.append(
                b + v * (d + 2.75) + w * np.cos(a[:, None]) * across + h * np.sin(a[:, None]) * other
            )
        skin(gold, loops)
        plane(gold, loops[-1])


def pickups():
    for u in [546, 659, 767]:
        x = X(u)
        single = u == 659
        w = 17.35 if single else 36.1
        box(cavity, x, 0, -8.12, w + 1.64, 70.72, 0.44, w / 2 if single else 4, 0.15)
        for side in [-1, 1]:
            screw(
                x,
                (38.55 if single else 38.93) * side,
                -8,
                2.64 if single else 1.93,
                gold if single else steel,
            )
        for shift in [0] if single else [-8.78, 8.78]:
            a = x + shift
            box(plastic, a, 0, -7.88, 17.31, 68.3, 9 if single else 8.82, 8.5, 0.83, n=7)
            for i in range(6):
                y = (i - 2.5) * (10.35 if u == 546 else 10.12)
                cyl(cavity, a, y, 0.93, 2.9 if single else 2.36, 0.29, 16)
                if single:
                    cyl(steel, a, y, 1.18, 2.62, 0.26, 16, 0.13)
                else:
                    cyl(gold, a, y, 1.14, 2.16, 0.8, 16, 0.26)
                    cyl(brass, a, y, 1.94, 1.08, 0.07, 6)
                    cyl(black, a, y, 2.005, 0.87, 0.07, 6)
            if not single:
                for side in (-1, 1):
                    cyl(black, a, 20.5 * side, 1.01, 0.73, 0.16, 8)


def controls():
    for u, v in pots:
        x, y = X(u), Y(v)
        cyl(cavity, x, y, -8.1, 13, 0.5, 30)
        lathe(
            plastic,
            x,
            y,
            [(-7.7, 10), (-6, 13), (-5.35, 13.13), (-4.42, 12.8), (-3.64, 9.22), (4.5, 8.7), (5.05, 8.34)],
            40,
        )
        for i in range(40):
            a = i * pi / 20
            tube(
                plastic,
                [x + 9.17 * cos(a), y + 9.17 * sin(a), -3.62],
                [x + 8.58 * cos(a), y + 8.58 * sin(a), 4.65],
                0.27,
                4,
            )
        lathe(dials, x, y, [(-5.22, 12.94), (-4.23, 12.82), (-3.32, 9.34)], 48, base=False)
        cyl(dials, x, y, 5, 8.29, 0.28, 40, 0.26)
    x, y = X(572), Y(662)
    box(cavity, x, y, -8.11, 30.21, 1.84, 0.37, 0.71, 0.1, 0.713)
    for u, v in [(536, 696), (609, 628)]:
        screw(X(u), Y(v), -8, 2.81)
    tube(steel, [x, y, -8], [x + 2, y + 1.8, 7], 0.93)
    box(plastic, x + 2, y + 1.8, 4, 6.64, 4.8, 5.6, 1.87, 0.95, -0.83)


def tremolo():
    # Edge pivot posts, individual locking saddles, six fine tuners and their
    # relief channels. The movable string segment ends exactly at x=648.
    x = X(438)
    box(cavity, x + 6.7, 0, -10.52, 58, 97, 0.56, 4)
    box(black, x + 6.7, 0, -10.4, 55, 94, 3.82, 4)
    box(brass, x + 4.1, 0, -7.05, 47, 91, 7.48, 3.4, 0.68)
    box(gold, x + 3.8, 0, 0.3, 45, 91, 1.12, 3.25, 0.53)
    box(cavity, 655.8, 0, 1.39, 40.6, 65.5, 0.31, 1.25)
    for side in (-1, 1):
        box(brass, x + 2, side * 43, 1.4, 36.65, 1.4, 0.89, 0.54, 0.34)
        box(gold, x + 9, side * 38, 1.36, 23.8, 8.8, 1.9, 3, 0.86)
    for y in (-36.2, 36.2):
        cyl(cavity, x - 13.56, y, 1.32, 5.36, 0.41)
        screw(x - 13.56, y, 1.58, 4.32, black, True)
    box(black, 682, 0, -10.46, 36.1, 66.15, 4.37, 3)
    box(gold, 685.73, 0, -7, 13.34, 65, 8.39, 2, 0.94)
    box(brass, 689, 0, 1.38, 1.1, 64.55, 0.74, 0.45)
    for i in range(6):
        y = (i - 2.5) * 10.8
        # Recesses underneath each saddle remain open. The locking block and
        # adjusting slot are staggered to follow the individual strings.
        p = 646 + [1.4, 0.65, -0.2, 0.73, -0.17, -0.82][i]
        box(gold, p + 9, y, 1.68, 37.47, 9.33, 1.09, 1.05, 0.48)
        box(brass, p, y, 2.65, 19.2, 8.68, 1.13, 1.29, 0.54)
        box(cavity, p - 2.58, y, 3.76, 11.84, 5.39, 0.31, 1.18, 0.07)
        screw(p - 5.5, y, 4.05, 2.43, black, True)
        for side in (-1, 1):
            box(gold, p + 5.6, y + side * 2.94, 3.18, 13.15, 2.67, 2.34, 0.92, 0.81)
            box(brass, p + 16.3, y + side * 3.84, 2.73, 11.47, 1.18, 1.05, 0.43, 0.41)
        tube(gold, [648, y - 2.5, 3], [648, y + 2.5, 3], 0.91, 12)
        tube(steel, [648, y, 4], [p + 15.8, y, 3.33], 0.52 - 0.077 * i, 8)
        box(cavity, p + 16.17, y, 2.74, 8.11, 6.32, 0.27, 0.51)
        box(black, p + 16.17, y, 3.03, 5.14, 5.75, 1.27, 0.49, 0.33)
        tube(brass, [p + 18, y, 3.27], [690, y, 5.3], 1.61)
        for k in range(4):
            f = p + 20 + k * 1.4
            tube(gold, [f, y, 3.63], [f + 0.63, y, 3.72], 1.95, 10)
        tube(black, [676, y, 4.79], [686, y, 5.1], 2.11, 14)
        # The six shadowed grooves are individually milled into the finish.
        box(lacquer, 703.5, y, -10.44, 34.19, 10.56, 0.65, 4.91, 0.31)
        tube(black, [680, y, -1], [705, y, -1], 1.56)
        tube(black, [701, y, -1], [708.42, y, -1], 3.19)
        cyl(cavity, 695.51, y, -10, 3.28, 16.31)
        lathe(black, 695.51, y, [(6.18, 3.4), (6.49, 4.26), (9.83, 4.26), (10.46, 3.81)], 20)
        cyl(cavity, 695.51, y, 10.42, 2.82, 0.11, 16)
        cyl(black, 695.51, y, 10.51, 2.41, 0.2, 12, 0.17)
        for j in range(18):
            a = j * pi / 9
            u, v = 695.51 + 4.21 * cos(a), y + 4.21 * sin(a)
            tube(black, [u, v, 6.8], [u, v, 9.85], 0.21, 4)
    x, y = X(422), Y(526)
    cyl(black, x, y, 1.34, 6.04, 4.21, 23, 0.46)
    cyl(gold, x, y, 5.52, 5.24, 1.11, 22, 0.42)
    path = [
        [x, y, 4.55],
        [x, y, 20],
        [x - 0.69, y + 0.25, 23],
        [x - 2.27, y + 0.61, 25.34],
        [x - 5.21, y + 1.24, 26.43],
        [X(602), Y(573), 29],
        [X(618), Y(576), 29.5],
        [X(639), Y(578), 29.6],
        [X(775), Y(583), 33],
    ]
    for a, b in zip(path, path[1:]):
        tube(black, a, b, 2.7, 16)
    tube(black, path[-1], [X(780), Y(583), 33.25], 2.5, 16)


def export():
    for mat in batches:
        mat.realize()
    target = here.parents[1] / "site" / "guitar" / "models" / "jem.glb"
    target.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(target),
        export_format="GLB",
        export_animations=False,
        export_yup=False,
        export_image_format="JPEG",
        export_jpeg_quality=92,
    )
    print("JEM7VP", target.stat().st_size, "bytes")
    if os.getenv("GUITAR_BLEND_DIR") or os.getenv("GUITAR_PREVIEW"):
        strings = Surface("Open strings (preview)", (226, 220, 212), 0.25, 0.68)
        for i, d in enumerate([0.23, 0.28, 0.41, 0.61, 0.81, 1.07]):
            tube(strings, [0, (2.5 - i) * 7, 1.7], [L, (2.5 - i) * 10.8, 4], d / 2, 12)
        strings.realize()
    scene = bpy.context.scene
    scene.unit_settings.system = "METRIC"
    scene.unit_settings.scale_length = 0.001
    for area in bpy.context.screen.areas:
        if area.type == "VIEW_3D":
            view = area.spaces.active
            view.clip_end = 5000
            view.region_3d.view_distance = 884
            view.region_3d.view_location = (295, 0, 0)
            view.region_3d.view_rotation = (1, 0, 0, 0)
            view.region_3d.view_perspective = "ORTHO"
            view.overlay.show_overlays = False
            view.shading.type = "MATERIAL"
    if os.getenv("GUITAR_BLEND_DIR"):
        dest = Path(os.environ["GUITAR_BLEND_DIR"])
        dest.mkdir(parents=True, exist_ok=True)
        bpy.context.preferences.filepaths.save_version = 0
        bpy.ops.file.pack_all()
        bpy.ops.wm.save_as_mainfile(filepath=str(dest / "JEM.blend"), compress=True)
    if os.getenv("GUITAR_PREVIEW"):
        scene.render.engine = "CYCLES"
        scene.cycles.samples = 4
        scene.cycles.use_denoising = True
        scene.world = bpy.data.worlds.new("Studio")
        scene.world.color = (0.5, 0.52, 0.55)
        scene.view_settings.view_transform = "Standard"
        scene.render.resolution_x = 2140
        scene.render.resolution_y = 752
        scene.render.resolution_percentage = 100
        bpy.ops.object.camera_add(location=(296, 0, 1100))
        cam = scene.camera = bpy.context.object
        cam.rotation_euler[2] = pi
        cam.data.type = "ORTHO"
        cam.data.clip_end = 4000
        cam.data.ortho_scale = 1032
        for x, y, z, w, h, power in [
            (200, 240, 750, 1520, 170, 4200000),
            (540, -330, 660, 900, 130, 2250000),
            (-170, -160, 510, 400, 50, 640000),
        ]:
            bpy.ops.object.light_add(type="AREA", location=(x, y, z))
            light = bpy.context.object.data
            light.shape = "RECTANGLE"
            light.size, light.size_y, light.energy = w, h, power
        scene.render.filepath = str(Path(os.environ["GUITAR_PREVIEW"]) / "jem.png")
        bpy.ops.render.render(write_still=True)


alder()
neck()
peghead()
pickups()
controls()
tremolo()
export()
