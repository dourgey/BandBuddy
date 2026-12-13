"""Blender asset builder, launched with a temporary texture directory by surfaces.py."""

from math import sin, cos, pi
from pathlib import Path
import os
import random
import sys

import bpy
import numpy as np

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here))
import shapes as s  # noqa: E402 - Blender does not put the script directory on sys.path.

tmpdir = Path(sys.argv[-2])
model = sys.argv[-1]
lp = model == "lp"
L = 628 if lp else 648
random.seed(1958)
bpy.ops.wm.read_factory_settings(use_empty=True)
batches = []


def srgb(c):
    return tuple((v / 255 / 12.92 if v < 10 else ((v / 255 + 0.055) / 1.055) ** 2.4) for v in c) + (1.0,)


class Surface:
    """Batch by material. Every finish is one glTF draw call, including screws and bevels."""

    def __init__(self, name, color, roughness=0.4, metallic=0.0, maps=False):
        mat = self.mat = bpy.data.materials.new(name)
        if not mat.node_tree:
            mat.use_nodes = True
        mat.use_backface_culling = True
        nodes, links = mat.node_tree.nodes, mat.node_tree.links
        shader = nodes.get("Principled BSDF")
        shader.inputs["Metallic"].default_value = metallic
        shader.inputs["Roughness"].default_value = roughness
        self.uv = None
        self.verts = []
        self.faces = []
        self.smooth = []
        batches.append(self)
        if isinstance(color, str):
            self.uv = s.RECT[color]
            tex = nodes.new("ShaderNodeTexImage")
            tex.image = bpy.data.images.load(str(tmpdir / (color + ".jpg")))
            links.new(tex.outputs["Color"], shader.inputs["Base Color"])
            if maps:
                orm = nodes.new("ShaderNodeTexImage")
                orm.image = bpy.data.images.load(str(tmpdir / (color + "-orm.jpg")))
                orm.image.colorspace_settings.name = "Non-Color"
                sep = nodes.new("ShaderNodeSeparateColor")
                links.new(orm.outputs["Color"], sep.inputs[0])
                links.new(sep.outputs["Green"], shader.inputs["Roughness"])
                links.new(sep.outputs["Blue"], shader.inputs["Metallic"])
        else:
            shader.inputs["Base Color"].default_value = srgb(color)

    def add(self, verts, faces, smooth=True):
        n = len(self.verts)
        self.verts.extend(verts)
        for f in faces:
            self.faces.append(tuple(int(i) + n for i in f))
            self.smooth.append(smooth)

    def realize(self):
        if not self.faces:
            return
        mesh = bpy.data.meshes.new(self.mat.name)
        mesh.from_pydata(self.verts, [], self.faces)
        mesh.materials.append(self.mat)
        mesh.polygons.foreach_set("use_smooth", self.smooth)
        if self.uv:
            xmin, xmax, ymin, ymax = self.uv
            coords = (np.asarray(self.verts)[:, :2] - [xmin, ymin]) / [xmax - xmin, ymax - ymin]
            if self.mat.name == "Mahogany":
                x, y, z = np.asarray(self.verts).T
                coords = np.stack([(x + 0.22 * y) / 315.0, (z + 61.0 + y * 0.05) / 72.0], 1)
            uv = mesh.uv_layers.new()
            ids = np.empty(len(mesh.loops), "int32")
            mesh.loops.foreach_get("vertex_index", ids)
            uv.uv.foreach_set("vector", coords[ids].astype("float32").ravel())
        mesh.validate(verbose=False)
        mesh.update()
        obj = bpy.data.objects.new(self.mat.name, mesh)
        bpy.context.scene.collection.objects.link(obj)


cap = Surface("Bronze powder nitro" if lp else "Butterscotch ash", "body", maps=True)
board = Surface(
    "Rosewood and pearloid" if lp else "Worn maple and phenolic",
    "board",
    0.49,
    maps=(tmpdir / "board-orm.jpg").exists(),
)
head = Surface("Peghead", "head", 0.35, maps=(tmpdir / "head-orm.jpg").exists())
guard = Surface("Bakelite guard", "guard", 0.41)
metal = Surface("Oxidized nickel", "metal", maps=True)
silver = Surface("Polished steel", (228, 227, 219), 0.20, 0.89)
wire = Surface("Nickel strings", (222, 218, 198), 0.36, 0.63)
black = Surface("Ebonite", (29, 26, 23), 0.35)
seam = Surface("Recess", (23, 15, 12), 0.91)
ivory = Surface("Aged binding", (239, 211, 157), 0.38)
bone = Surface("Nut", (250, 231, 193), 0.43)
back = Surface("Mahogany" if lp else "Swamp ash", (103, 44, 21) if lp else (201, 120, 37), 0.36)
if lp:
    # Grain runs the length of the neck and across the deep rim. Bake a small
    # tile here so this additional side texture can share the existing material.
    w, h = 768, 160
    side = bpy.data.images.new("Mahogany grain", width=w, height=h, alpha=False)
    u, v = np.meshgrid(np.arange(w) * 2 * pi / w, np.arange(h) * 2 * pi / h)
    phase = v + 0.051 * np.sin(2 * u + np.sin(v)) + 0.017 * np.sin(5 * u + v)
    grain = 1 + 0.17 * np.cos(phase * 12) + 0.12 * np.cos(phase * 5) + 0.12 * np.sin(phase * 37)
    grain += 0.18 * np.sin(2 * u + 7 * v) + np.random.default_rng(1957).normal(0, 0.085, grain.shape)
    rgba = np.empty((h, w, 4), dtype="float32")
    rgba[:, :, :3] = grain[:, :, None] * np.array([0.415, 0.174, 0.083])
    rgba[:, :, 3] = 1
    side.pixels.foreach_set(rgba.ravel())
    side.pack()
    tree = back.mat.node_tree
    texture = tree.nodes.new("ShaderNodeTexImage")
    texture.image = side
    tree.links.new(texture.outputs["Color"], tree.nodes.get("Principled BSDF").inputs["Base Color"])
    back.uv = s.RECT["body"]
maple = Surface("Maple", (196, 127, 59), 0.38)
bronze = Surface("Brass", (229, 163, 76), 0.26, 0.72)
if lp:
    # Transparent cap over a recessed metal post, without a transmission pass in WebGL.
    amber = Surface("Amber", (219, 130, 37), 0.128, 0.19)
    amber.mat.surface_render_method = "BLENDED"
    amber.mat.node_tree.nodes.get("Principled BSDF").inputs["Alpha"].default_value = 0.39
    stem = Surface("Burnished shaft", (152, 63, 13), 0.34, 0.56)
    print_ink = Surface("Silkscreen controls", "decals", 0.22, 0.34)
else:
    print_ink = (
        Surface("Stamped steel", "decals", 0.24, 0.90) if (tmpdir / "decals.jpg").exists() else metal
    )
chrome = Surface("Chrome plating", "metal", maps=True)
nickel = Surface("Nickel covers", "metal", maps=True)
tulip = Surface("Translucent keystone", (241, 230, 175), 0.26, 0.05)


def skin(mat, loops, close=True, smooth=True):
    """Join successive contour rings with outward-facing quads."""
    n = len(loops[0])
    faces = []
    for k in range(len(loops) - 1):
        for j in range(n if close else n - 1):
            a, b = k * n + j, k * n + (j + 1) % n
            faces.append((a, b, b + n, a + n))
    mat.add(np.vstack(loops), faces, smooth)


def plane(mat, xyz, flip=False):
    mat.add(xyz, [range(len(xyz) - 1, -1, -1) if flip else range(len(xyz))], False)


def lift(poly, z):
    return np.c_[poly, np.broadcast_to(z, len(poly))]


def plate(mat, poly, z0, z1, bevel=0.25, slope=0, side=None):
    bevel = min(bevel, (z1 - z0) * 0.49)

    def z(p, h):
        return lift(p, h + slope * p[:, 0])

    loops = [z(poly, z0)]
    if bevel > 0.001:
        loops.append(z(poly, z1 - bevel))
        loops.append(z(s.inset(poly, bevel * 0.293), z1 - bevel * 0.293))
        poly = s.inset(poly, bevel)
    loops.append(z(poly, z1))
    skin(side or mat, loops)
    plane(mat, loops[-1])
    plane(side or mat, loops[0], True)


def box(mat, x, y, z, w, h, d, r=0.8, bevel=0.25, angle=0, n=4):
    r = min(r, w * 0.45, h * 0.45)
    plate(mat, s.rounded(x, y, w, h, r, angle, n), z, z + d, min(r * 0.9, bevel))


def circle(x, y, r, n, angle=0):
    t = angle + np.arange(n) * 2 * pi / n
    return np.stack([x + r * np.cos(t), y + r * np.sin(t)], axis=1)


def lathe(mat, x, y, profile, n=20, angle=0, base=True, smooth=True):
    loops = [lift(circle(x, y, r, n, angle), z) for z, r in profile]
    skin(mat, loops, smooth=smooth)
    plane(mat, loops[-1])
    if base:
        plane(mat, loops[0], True)


def cyl(mat, x, y, z, r, h, n=16, b=0, angle=0):
    profile = [(z, r)]
    if b:
        profile.append((z + h - b, r))
    profile.append((z + h, r - b))
    lathe(mat, x, y, profile, n, angle, False, n > 8)


def tube(mat, a, b, r, n=10):
    axis = np.subtract(b, a)
    axis = axis / np.linalg.norm(axis)
    up = [0, 0, 1] if abs(axis[2]) < 0.99 else [1, 0, 0]
    u = np.cross(axis, up)
    u /= np.linalg.norm(u)
    ring = circle(0, 0, r, n) @ np.stack([u, np.cross(axis, u)])
    skin(mat, [ring + a, ring + b])
    plane(mat, ring + b)
    plane(mat, ring + a, True)


def screw(x, y, z, r=2.8, cross=False):
    a = random.uniform(0, pi)
    cyl(seam, x, y, z - 0.06, r + 0.42, 0.13, 12)
    lathe(metal, x, y, [(z, r), (z + 0.53, r), (z + 0.94, r * 0.8)], 14, base=False)
    for i in range(1 + int(cross)):
        rect = s.rounded(x, y, 1.47 * r, 0.28 * r, 0.09, a + i * pi / 2, 2)
        plane(seam, lift(rect, z + 0.96 + i * 0.02))


def guitar_body():
    if lp:
        pts = s.LP
        skin(
            back,
            [lift(s.inset(pts, 4), -58), lift(s.inset(pts, 1), -57), lift(pts, -54), lift(pts, -18)],
        )
        plane(back, lift(s.inset(pts, 4), -58), True)
        skin(
            ivory,
            [
                lift(pts, -18),
                lift(pts, -12.5),
                lift(s.inset(pts, 0.35), -11.8),
                lift(s.inset(pts, 1.45), -11.5),
            ],
        )
    else:
        pts = s.TELE
        plane(back, lift(s.inset(pts, 5), -51), True)
        skin(
            back,
            [lift(s.inset(pts, 5), -51), lift(s.inset(pts, 1.5), -49.5), lift(pts, -46), lift(pts, -11)],
        )
        skin(
            cap,
            [
                lift(pts, -11),
                lift(s.inset(pts, 0.58), -8.4),
                lift(s.inset(pts, 2.2), -6.64),
                lift(s.inset(pts, 4.8), -6),
            ],
        )
    surface = np.load(tmpdir / "cap.npz")
    cap.add(surface["xyz"], surface["faces"])
    # Two small mushroom-shaped strap pins.
    for start, offset, height in (
        [(812, 0, -38), (383, -65, -32)] if lp else [(805, 0, -26), (378, -86, -25)]
    ):
        direction = 1 if start > 550 else -1
        a = np.array([start, offset, height])
        v = np.array([direction, 0, 0])
        tube(black, a - 6 * v, a + 2 * v, 6.45, 16)
        tube(metal, a + 2 * v, a + 8 * v, 3.8, 16)
        tube(silver, a + 8 * v, a + 10 * v, 6.65, 16)


def neck():
    end = s.fret(L, 22) + 8.0
    # Curved fingerboard and rolled edges. The fret-wire centers coincide with the
    # runtime physics plane. Slight crown falloff across the strings avoids a flat neck.
    radius = 390 if lp else 320

    heel_radius = 1.45 if lp else 6

    def profile(x):
        dx = max(0, x - end + heel_radius)
        return s.board_width(x, L) * 0.5 - heel_radius + np.sqrt(max(0, heel_radius**2 - dx**2))

    def arch(y):
        return -y * y / (radius * 2)

    runs = np.r_[
        np.linspace(0, end - heel_radius, 16),
        end - heel_radius + heel_radius * np.sin(np.linspace(0.19, pi / 2, 8)),
    ]
    for sign in [-1, 1]:
        edge = np.array([[x, sign * profile(x), arch(profile(x))] for x in runs])
        if sign > 0:
            edge = edge[::-1]
        skin(
            ivory if lp else maple,
            [edge - [0, 0, 5], edge - [0, 0, 0.46], edge + [0, -0.27 * sign, 0]],
            False,
        )
        if lp:
            skin(ivory, [edge + [0, -0.27 * sign, 0], edge + [0, -1.55 * sign, 0.11]], False)
    inset = 1.55 if lp else 0.27
    loops = []
    for x in runs[::-1]:
        ys = np.linspace(-profile(x) + inset, profile(x) - inset, 25)
        loops.append(np.stack([np.full(25, x), ys, arch(ys)], 1))
    skin(board, loops, False)
    plane(
        back if lp else maple,
        np.vstack([loops[0], [end, profile(end), -7], [end, -profile(end), -7]])[::-1],
    )
    # Rounded C neck back, transitioning to a flatter heel.
    rings = []
    for x in [-5, 0, 36, 120, 240, 320, 365, 385, 403, 424, *runs[-9:]]:
        a = np.linspace(pi, 2 * pi, 22)
        depth = 16 + x / 115 + np.clip((x - 365) / 52, 0, 1) * 7
        rings.append(
            np.stack(
                [np.full_like(a, x), profile(x) * np.cos(a), -5 + arch(profile(x)) + depth * np.sin(a)],
                1,
            )
        )
    skin(back if lp else maple, rings, False)
    for i in range(1, 23):
        x = s.fret(L, i)
        half = profile(x) - (0.78 if lp else 0.41)
        rings = []
        # Convex polished fret crowns and individual bevels at the ends.
        for y, trim in [
            (-half, 0.34),
            (-half + 0.65, 0),
            (-half * 0.7, 0),
            (-half * 0.4, 0),
            (0, 0),
            (half * 0.4, 0),
            (half * 0.7, 0),
            (half - 0.65, 0),
            (half, 0.34),
        ]:
            a = np.linspace(pi, 0, 10)
            strips = np.stack(
                [x + 1.19 * np.cos(a), np.full_like(a, y), arch(y) - 0.08 + (1.14 - trim) * np.sin(a)], 1
            )
            rings.append(strips)
        skin(silver, rings, False)
        plane(metal, rings[0], True)
        plane(metal, rings[-1])
        if i in (3, 5, 7, 9, 12, 15, 17, 19, 21):
            m = (x + s.fret(L, i - 1)) / 2
            for pos in [m - 3, m + 3] if i == 12 else [m]:
                h = profile(pos)
                tube(black, [pos, -h + 0.3, -3.9], [pos, -h - 0.05, -3.9], 1.02, 10)
    box(bone, -2.4, 0, -5, 4.84, 42.46, 6.62, 0.73, 0.47)
    for j in range(6):
        box(seam, -2.4, 17.5 - j * 7, 1.57, 4.7, 0.39 + j * 0.18, 0.055, 0.08, 0.015, n=2)


def tuner_button(x, y, h, i, sign):
    """Loft each paddle around its lateral shaft, with independent tuner rotations."""
    axis = np.array([0.0, float(sign), 0.0]) if lp else np.array([-0.316, -0.949, 0.0])
    center = np.array([x + (6 if lp else 0), y, h - 17])
    tube(nickel, center, center + axis * (25 if lp else 16), 2.15, 12)
    tube(metal, center + axis * (13 if lp else 10), center + axis * (19 if lp else 13), 3.1, 12)
    rotation = (
        [-0.3, 0.73, 1.45, -0.74, 0.08, 1.16] if lp else [-0.09, 1.03, -0.58, 1.54, -0.82, 0.33]
    )[i]
    across = np.cross(axis, [0, 0, 1])
    u = across * cos(rotation) + np.array([0, 0, sin(rotation)])
    v = np.cross(axis, u)
    path = (
        [
            (17, 4, 2.5),
            (19, 5, 3.5),
            (22, 5.3, 3.35),
            (24, 7.1, 3.3),
            (32, 8.8, 3.7),
            (35, 8.7, 3.5),
            (36, 8.1, 2.9),
        ]
        if lp
        else [
            (13.5, 3.3, 1.86),
            (15, 5.8, 2.95),
            (17, 7.12, 3.25),
            (20, 7.55, 3.63),
            (22, 7.04, 3.24),
            (24, 5.51, 2.85),
            (25, 3.33, 1.83),
            (25.5, 1.23, 0.81),
        ]
    )
    mat = tulip if lp else chrome
    rings = []
    t = np.linspace(0, 2 * pi, 20, endpoint=False)[:, None]
    for length, w, d in path:
        bevel = np.cos(t) ** 4 * 1.7 if lp and length >= 32 else 0
        extension = 2.6 if lp else 1
        rings.append(
            center + axis * (length + extension + bevel) + w * np.cos(t) * u + d * np.sin(t) * v
        )
    skin(mat, rings)
    plane(mat, rings[0], True)
    plane(mat, rings[-1])


def peghead():
    slope = 0.245 if lp else 0.0
    zbase = -0.45 if lp else -7.1

    def z(x):
        return slope * x + zbase

    pts = s.LP_HEAD if lp else s.TELE_HEAD
    plate(head, pts, zbase - 14.5, zbase, 0.62, slope, back if lp else maple)
    if lp:
        bell = s.outline(
            (-8, -2),
            (-12, -4, -10, -9, -10, -13.7),
            (-19, -9, -30, -10, -44, -10),
            (-51, -10, -53, -7, -55, -4),
            (-60, -4, -60, 4, -55, 4),
            (-53, 7, -51, 10, -44, 10),
            (-30, 10, -19, 9, -10, 13.7),
            (-10, 9, -12, 4, -8, 2),
        )
        plate(bone, bell, zbase, zbase + 1.45, 0.25, slope)
        plate(black, s.inset(bell, 1.33), zbase + 1.4, zbase + 1.8, 0.12, slope)
        for x in (-12, -55):
            screw(x, 0, z(x) + 1.8, 1.82)
    else:
        skin(
            head,
            [
                np.array([[x, -21, h], [x, 21, h]])
                for x, h in [(-4.8, 0), (-6, -0.15), (-11, -3.5), (-16, -6), (-24, -7.05)]
            ],
            False,
        )
        plug = s.outline((-5.1, -4.67), (-8.26, -4.32, -8.26, 4.32, -5.1, 4.67))
        plate(seam, plug, -2.1, 0.04, 0.22)
    for i, (x, y) in enumerate(s.LP_PEGS if lp else s.TELE_PEGS):
        sign = (1 if y > 0 else -1) if lp else -1
        idx = (i if sign < 0 else 8 - i) if lp else i
        h = z(x)
        cyl(seam, x, y, h - 1.52, 5.42, 1.68, 22, 0.1)
        lathe(
            nickel,
            x,
            y,
            [(h - 1.5, 5.32), (h + .31, 5.32), (h + .58, 5.1), (h + .68, 4.62),
             (h + 1.58, 4.26), (h + 1.74, 4.08), (h + 1.74, 3.3)],
            24,
            angle=i * .42,
        )
        cyl(seam, x, y, h + 1.7, 3.78, 0.18)
        lathe(chrome, x, y, [(h + 1.65, 3.1), (h + 8, 2.92), (h + 9, 3.23), (h + 9.8, 2.74)], 16, angle=i)
        gauge = 0.61 - 0.095 * idx
        for a in range(2 + idx // 2):
            cyl(wire, x, y, h + 3.5 + (gauge + 0.23) * a, 3.53 + gauge, gauge + 0.14, 24, 0.22)
        if lp:
            # A slightly convex, burnished crown breaks up the reflection of the studio.
            gleam = [0.09, -0.12, 0.26, -0.2, 0.07, -0.24][i]
            crown = []
            for r, rise in [(2.76, 9.7), (2.52, 10.1), (1.7, 10.56), (0.66, 10.78), (0.13, 10.81)]:
                xy = circle(x, y, r, 20)
                crown.append(lift(xy, h + rise + 0.16 * (xy[:, 0] - x) + gleam * (xy[:, 1] - y)))
            skin(chrome, crown)
            plane(chrome, crown[-1])
        else:
            cyl(metal, x, y, h + 9.8, 2.64, 0.19, 12)
            box(seam, x, y, h + 9.98, 5.2, 1.28, 0.08, 0.34, 0, angle=i * 0.78)
            cyl(black, x, y, h + 9.98, 1.18, 0.12, 12)
        tuner_button(x, y, h, i, sign)
        target = y - sign * (3.42 + gauge)
        if lp:
            end = x + [1.6, -0.94, 2.7, 2.1, -1.2, -0.42][i]
            tube(wire, [x, y, h + 6.3], [end, y + sign * (4.8 + i % 3), h + 7.1], gauge, 8)
        tube(wire, [x, target, h + 5], [-4.8, -17.5 + 7 * idx, 1.68], 0.61 - 0.095 * idx, 8)
    if not lp:
        # Round 1950s string retainer for the two highest strings.
        cyl(metal, -90, 14, -7.1, 1.45, 7.5)
        lathe(chrome, -90, 14, [(0.35, 4.8), (1.57, 4.7), (2.23, 3.53)], 24)
        screw(-90, 14, 2.23, 2.12)


def domed(mat, x, y, w, h, r, z0, z1, bulge):
    """Soft reflection roll-off on stamped pickup covers and polished control plates."""
    loops = []
    for scale, z in [
        (0, z0),
        (0, z1 - bulge - 1.45),
        (0.39, z1 - bulge - 0.45),
        (1.45, z1 - bulge),
        (w * 0.13, z1 - bulge * 0.52),
        (w * 0.27, z1 - bulge * 0.16),
        (w * 0.42, z1),
    ]:
        k = min(w, h, 2 * r) / w
        inset = scale * k
        poly = s.rounded(x, y, w - 2 * inset, h - 2 * inset, max(0.12, r - inset), n=8)
        loops.append(lift(poly, z))
    skin(mat, loops)
    plane(mat, loops[-1])


def les_paul():
    # The cream guard follows the cutaway with a steel mounting bracket above the waist.
    plate(guard, s.LP_GUARD, -2, 0.28, 0.43, side=ivory)
    for x, y in s.LP_SCREWS:
        screw(x, y, 0.28, 2.38, True)
    tube(nickel, [582, 82, -2], [564, 101, -3], 2.4)
    box(nickel, 565, 100, -11, 8.8, 13.1, 9, 1.4, 0.73, 0.74)
    for x, offset in zip(s.LP_PICKUPS, [-9.6, 9.6]):
        box(black, x, 0, -11.5, 46.2, 91.2, 10.7, 4)
        box(ivory, x, 0, -8, 45.5, 90.5, 8.16, 4, 1)
        box(seam, x, 0, 0.14, 40, 73.75, 0.15, 4.8)
        domed(nickel, x, 0, 38.4, 71.85, 4.75, -2, 1.61, 0.6)
        for y in [-40.2, 40.2]:
            for a in [-18.6, 18.6]:
                screw(x + a, y, 0.16, 2.04, True)
            screw(x, y, 0.16, 2.38)
        for n in range(6):
            screw(x + offset, (n - 2.5) * (9.7 if x < 500 else 10.1), 1.48, 2.48)
    # Slanted ABR bridge. Saddle contact points stay at X=L for the dynamic wires.
    tilt = 0.067
    box(nickel, L, 0, -4, 12.46, 83.52, 6.13, 4.35, 0.68, tilt)
    box(seam, L, 0, 2.08, 8.7, 62, 0.14, 1, 0.06, tilt)
    for y in (-37, 37):
        x = L - tilt * y
        cyl(metal, x, y, -9, 7.67, 9, 32, 0.45)
        cyl(chrome, x, y, -0.8, 5.81, 3.55, 22, 0.26)
        screw(x, y, 2.74, 3.46)
    for n in range(6):
        y = (n - 2.5) * 10.4
        x = L - tilt * y
        # Sloping milled saddle shoulders, with the witness edge at scale length.
        direction = 1 if n in (0, 1, 3) else -1
        saddle = []
        for dx, height, w in [
            (-2.55, 2.23, 4.12),
            (-1.96, 2.89, 3.96),
            (-0.24, 3.84, 3.43),
            (0, 3.96, 3.41),
            (0.43, 3.86, 3.62),
            (1.6, 3.75, 3.88),
            (2.44, 2.31, 4.13),
        ]:
            saddle.append(
                np.array(
                    [
                        [L + dx * direction, y + s * direction, height - 0.023 * s * s]
                        for s in (w, w * 0.52, 0.34, -0.34, -w * 0.52, -w)
                    ]
                )
            )
        skin(chrome, saddle, False)
        tube(silver, [x - 8, y, 1.98], [x + 5, y, 1.98], 1.18)
        tube(nickel, [x - 8, y, 1.98], [x - 6.3, y, 1.98], 2.5)
        tube(wire, [L, y, 4], [s.LP_TAIL - 7, y, 0.81], 0.61 - n * 0.095, 8)
    x = s.LP_TAIL
    box(nickel, x, 0, -5.2, 17.27, 99.4, 7.32, 7.9, 1.6, n=7)
    domed(chrome, x, 0, 17.74, 69.1, 8.7, -4.9, 5.45, 3.22)
    for y in [-42, 42]:
        cyl(seam, x, y, -8, 7.63, 10.63, 24, 0.54)
        cyl(nickel, x, y, 2.22, 6.88, 1.4, 24, 0.48)
        screw(x, y, 3.56, 5.84)
    for n in range(6):
        y = (n - 2.5) * 10.4
        tube(seam, [x - 9, y, 0.85], [x - 8, y, 0.85], 1.24)
    # Cream poker chip and amber switch.
    x, y = s.LP_SWITCH
    cyl(print_ink, x, y, -11, 17.2, 7.74, 48, 0.53)
    cyl(seam, x, y, -3.26, 8.45, 0.42)
    cyl(nickel, x, y, -2.87, 7.85, 2.96, 10, 0.44)
    cyl(black, x, y, 0.02, 4.82, 0.48)
    tube(silver, [x, y, -3], [x + 3, y, 6], 2.92)
    skin(
        tulip,
        [
            lift(circle(x + offset, y, r, 24), z)
            for z, r, offset in [
                (2, 4.2, 2),
                (9, 4.15, 4),
                (10.5, 3.8, 4.5),
                (11.68, 2.7, 4.75),
                (12.3, 1.44, 4.9),
                (12.48, 0.03, 5),
            ]
        ],
    )
    for k, (x, y) in enumerate(s.LP_KNOBS):
        cyl(seam, x, y, -11, 11.9, 6, 24)
        lathe(print_ink, x, y, [(-7, 13.1), (-3, 13.84), (-2.25, 13.75), (-0.55, 10)], 40)
        # The four pots sit on different parts of the carved top.
        dx, dy = [(-0.072, -0.164), (0.034, -0.05), (0.105, -0.14), (0.157, -0.069)][k]
        shell = []
        for z, r in [
            (-0.5, 10),
            (1.36, 9.38),
            (6.6, 8.97),
            (7.3, 8.7),
            (7.66, 8.1),
            (7.7, 7.3),
            (7.54, 6.52),
            (7.29, 5.32),
            (7.21, 0.91),
        ]:
            xy = circle(x + z * dx, y + z * dy, r, 40)
            shell.append(lift(xy, z - (xy[:, 0] - x) * dx - (xy[:, 1] - y) * dy))
        skin(amber, shell)
        plane(amber, shell[-1])
        lathe(
            stem,
            x,
            y,
            [(-0.4, 8.8), (1.2, 8.63), (3.7, 7.3), (4.44, 5.75), (4.31, 4.32)],
            32,
            base=False,
        )
        lathe(
            bronze,
            x + dx * 5,
            y + dy * 5,
            [(4.23, 4.23), (4.45, 4.02), (5.57, 3.51), (5.78, 3.0)],
            24,
            base=False,
        )
        box(stem, x + dx * 5, y + dy * 5, 5.76, 6.2, 0.75, 0.08, 0.18, 0, angle=k * 1.34)
        for i in range(32):
            theta = i * pi / 16
            a, b = 8.68 * cos(theta), 8.68 * sin(theta)
            tube(
                bronze,
                [x + a, y + b, 0.16],
                [x + a * 0.96 + dx * 4, y + b * 0.96 + dy * 4, 4.89],
                0.15,
                4,
            )
        plane(metal, [(x - 12, y + 2, -4), (x - 18, y, -3), (x - 12, y - 2, -4)])


def telecaster():
    plate(guard, s.TELE_GUARD, -6, -3.8, 0.63, side=black)
    for x, y in s.TELE_SCREWS:
        screw(x, y, -3.8, 2.71)
    box(seam, s.TELE_NECK, 0, -3.8, 15.7, 70.43, 0.2, 7.63, 0.1)
    domed(chrome, s.TELE_NECK, 0, 14.36, 69, 7.1, -3.6, 1.93, 1.78)
    # Rolled, stamped ashtray bridge and slanted single-coil pickup.
    box(print_ink, s.TELE_BRIDGE, 0, -6, 92, 80, 1.86, 4, 0.68)
    for sign in [-1, 1]:
        box(chrome, s.TELE_BRIDGE, 39.2 * sign, -4.2, 91, 1.66, 5.75, 0.82, 0.57)
    box(nickel, 669, 0, -5, 1.93, 78, 7.62, 0.68, 0.45)
    tilt = -0.278
    box(black, 603, 0, -4.2, 20.5, 75.32, 4.9, 10.1, 0.6, tilt, 6)
    box(black, 603, 0, 0.6, 18.86, 74.3, 1.42, 9.36, 0.6, tilt, 7)
    for i in range(6):
        y = (i - 2.5) * 10.24
        x = 603 - sin(tilt) * y
        cyl(seam, x, y, 2, 2.86, 0.17)
        cyl(metal, x, y, 2.14, 2.52, 0.82, 16, 0.4)
    for x, y in [(588, 4), (611, -26), (624, 19), (655, -34), (655, -11), (655, 11), (655, 34)]:
        screw(x, y, -4.14, 2.93)
    for k, y in enumerate([-20.8, 0, 20.8]):
        # Slightly staggered barrel saddles, threaded studs and spring coils.
        x = L + [1.26, -0.1, -1.26][k]
        tube(bronze, [x, y - 9.8, 0.03], [x, y + 9.8, 0.03], 3.95, 24)
        for j in [-8, 8]:
            cyl(seam, x, y + j, 3.76, 1.52, 0.25, 10)
            cyl(metal, x, y + j, 3.92, 1.21, 0.52, 10)
            box(seam, x, y + j, 4.43, 1.75, 0.45, 0.06, 0.1, 0, angle=y)
        tube(nickel, [x - 8, y, 0.2], [671, y, 0.2], 1.35)
        tube(chrome, [669, y, 0.2], [672, y, 0.2], 2.9)
        for i in range(7):
            k = x + 4.2 + 2 * i
            tube(silver, [k, y, 0.2], [k + 0.88, y, 0.2], 2.53, 10)
    for i in range(6):
        y = (i - 2.5) * 10.4
        cyl(seam, 665, y, -4.2, 1.92, 0.27, 12)
        tube(wire, [648, y, 4], [665, y, -3.92], 0.61 - i * 0.095, 8)
    # Polished control plate, barrel switch and knurled domed knobs.
    mid, y = s.TELE_CONTROL
    domed(chrome, mid, y, 170, 33, 16.4, -6, -3.5, 0.45)
    for x in [576, 735]:
        screw(x, y, -3.58, 2.94)
    box(seam, 604, y, -3.52, 37, 2.79, 0.36, 1.37, 0.07)
    for x in [584, 625]:
        screw(x, y, -3.54, 2.7)
    box(metal, 618, y, -3.55, 6.8, 2.75, 10)
    lathe(black, 618, y, [(6.4, 6.82), (9.55, 7.35), (14.85, 6.25), (15.9, 5.95), (16.3, 4.73)], 20)
    for x in [648, 715]:
        cyl(black, x, y, -3.65, 11.32, 1.43, 22, 0.4)
        rings = []
        # Small deviations in the axis of each pot turn the reflection
        # on its domed cap while keeping the barrel flush with the plate.
        slope = .039 if x == 648 else -.029
        for z, r in [(-2.22, 9.07), (.37, 9.07), (1.04, 10.24), (11.95, 10.24),
                     (13.32, 9.8), (14.8, 8.65), (15.54, 6.84), (15.77, 3.14), (15.80, .6)]:
            xy = circle(x, y, r, 40)
            rings.append(lift(xy, z + max(0, z - 11.95) * slope * (xy[:, 0] - x) / 3.85))
        skin(chrome, rings)
        plane(chrome, rings[-1])
        plane(chrome, rings[0], True)
        for i in range(38):
            theta = 2 * pi * i / 38
            dx, dy = 10.15 * cos(theta), 10.15 * sin(theta)
            tube(metal, [x + dx, y + dy, 1.3], [x + dx, y + dy, 11.95], 0.34, 5)


guitar_body()
neck()
peghead()
les_paul() if lp else telecaster()
for batch in batches:
    batch.realize()
out = here.parents[1] / "site" / "tools" / "guitar" / "models"
out.mkdir(parents=True, exist_ok=True)
bpy.ops.export_scene.gltf(
    filepath=str(out / (model + ".glb")),
    export_format="GLB",
    export_animations=False,
    export_yup=False,
    export_image_format="JPEG",
    export_jpeg_quality=88,
)
print("Finished", model, (out / (model + ".glb")).stat().st_size, "bytes")

# The web player generates these six wires dynamically. Keep a removable set
# of straight strings for viewing or rendering the standalone Blender sources.
if os.getenv("GUITAR_BLEND_DIR") or os.getenv("GUITAR_PREVIEW"):
    open_strings = Surface("Open strings (preview)", (225, 221, 209), 0.28, 0.68)
    for i, diameter in enumerate((0.31, 0.39, 0.49, 0.68, 0.92, 1.17)):
        offset = 2.5 - i
        tube(open_strings, [0, offset * 7, 1.7], [L, offset * 10.4, 4], diameter / 2, 12)
    open_strings.realize()

if os.getenv("GUITAR_BLEND_DIR"):
    dest = Path(os.environ["GUITAR_BLEND_DIR"]).resolve()
    dest.mkdir(parents=True, exist_ok=True)
    bpy.context.scene.unit_settings.system = "METRIC"
    bpy.context.scene.unit_settings.scale_length = 0.001
    for area in bpy.context.screen.areas:
        if area.type != "VIEW_3D":
            continue
        space = area.spaces.active
        space.clip_end = 5000
        space.region_3d.view_distance = 915
        space.region_3d.view_location = (330, 0, 0)
        space.region_3d.view_rotation = (1, 0, 0, 0)
        space.region_3d.view_perspective = "ORTHO"
        space.overlay.show_overlays = False
        space.shading.type = "MATERIAL"
    # The source textures live in a temporary directory.
    bpy.ops.file.pack_all()
    bpy.ops.wm.save_as_mainfile(filepath=str(dest / (model + ".blend")), compress=True)

# Optional previews for inspecting the geometry without shipping static artwork.
if os.getenv("GUITAR_PREVIEW"):
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.samples = 5
    scene.cycles.use_denoising = True
    scene.world = bpy.data.worlds.new("Studio")
    scene.world.color = (0.48, 0.48, 0.48)
    scene.view_settings.view_transform = "Standard"
    scene.render.resolution_x = 2240
    scene.render.resolution_y = 790
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    bpy.ops.object.camera_add(location=(326, 0, 1100))
    cam = scene.camera = bpy.context.object
    cam.data.type = "ORTHO"
    cam.data.clip_end = 4000
    cam.data.ortho_scale = 1080
    for x, y, z, size, h, power in [
        (160, 200, 420, 880, 160, 625000),
        (730, -230, 315, 470, 70, 220000),
    ]:
        bpy.ops.object.light_add(type="AREA", location=(x, y, z))
        key = bpy.context.object.data
        key.shape = "RECTANGLE"
        key.size, key.size_y, key.energy = size, h, power
    scene.render.filepath = str(Path(os.environ["GUITAR_PREVIEW"]) / (model + ".png"))
    bpy.ops.render.render(write_still=True)
