"""Blender batch geometry for the WBS42S, a snare and the player's hardware."""

from math import pi, cos, sin, radians
from pathlib import Path
from functools import lru_cache
import os
import sys
import bpy
import numpy as np
from mathutils import Vector

tmp = Path(sys.argv[-1])
out = Path(__file__).resolve().parents[2] / "site/guitar/models"
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.unit_settings.system = "METRIC"
scene.unit_settings.scale_length = 0.001


def material(name, source, rough, metal=0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    shader = m.node_tree.nodes.get("Principled BSDF")
    shader.inputs["Metallic"].default_value = metal
    shader.inputs["Roughness"].default_value = rough
    if isinstance(source, str):
        tex = m.node_tree.nodes.new("ShaderNodeTexImage")
        tex.image = bpy.data.images.load(str(tmp / (source + ".jpg")))
        m.node_tree.links.new(tex.outputs["Color"], shader.inputs["Base Color"])
    else:
        shader.inputs["Base Color"].default_value = [pow(x / 255, 2.2) for x in source] + [1]
    return m


chrome = material("DieCast", (232, 237, 238), 0.145, 0.95)
satin = material("Steel", (167, 168, 173), 0.31, 0.91)
rubber = material("Gaskets", (23, 21, 20), 0.69)
felt = material("Felt", (55, 51, 51), 0.81)
blue = material("OceanRipple", "blue", 0.215, 0.22)
brass = material("Bronze", "bronze", 0.34, 0.79)
wood = material("Hickory", "hickory", 0.49)
white = material("WhiteStick", (229, 225, 204), 0.62)
gold = material("Badge", (217, 165, 92), 0.28, 0.86)
coated = material("Coated", "snare", 0.635)
clear = material("Clear", "toms", 0.38)
ebony = material("Resonant", "bass", 0.47)
batter = material("BassBatter", "batter", 0.5)


@lru_cache(maxsize=None)
def loop(n):
    t = np.arange(n + 1) * (2 * pi / n)
    return np.c_[np.cos(t), np.sin(t)]


class Part:
    """Components share their animation pivot. Batch geometry by finish."""

    def __init__(self, name, pos=(0, 0, 0), tilt=0, lean=0):
        self.batch = {}
        self.obj = bpy.data.objects.new(name, None)
        self.obj.location = pos
        self.obj.rotation_euler = (radians(tilt), radians(lean), 0)
        scene.collection.objects.link(self.obj)

    def add(self, mat, verts, faces, uv=None, smooth=True):
        xyz, polygons, uvs, soft = self.batch.setdefault(mat, ([], [], [], []))
        n = len(xyz)
        xyz.extend(verts)
        polygons.extend([tuple(n + i for i in p) for p in faces])
        soft.extend([smooth] * len(faces))
        if uv is not None:
            uvs.extend(uv)

    def finish(self):
        for mat, (xyz, faces, uv, soft) in self.batch.items():
            mesh = bpy.data.meshes.new(self.obj.name + "_" + mat.name)
            mesh.from_pydata(xyz, [], faces)
            mesh.materials.append(mat)
            mesh.polygons.foreach_set("use_smooth", soft)
            if uv:
                assert len(uv) == len(xyz)
                ids = np.empty(len(mesh.loops), "int32")
                mesh.loops.foreach_get("vertex_index", ids)
                mesh.uv_layers.new().uv.foreach_set("vector", np.asarray(uv, "f")[ids].ravel())
            mesh.update()
            obj = bpy.data.objects.new(mesh.name, mesh)
            obj.parent = self.obj
            scene.collection.objects.link(obj)

    def lathe(self, mat, profile, n=48, center=(0, 0, 0), axis=None, planar=0, wrap=False):
        # Profile follows the outer wall upwards, then back toward the axis.
        planar_uv = None
        cyl = []
        for z, r in profile:
            cyl.append(np.column_stack([loop(n) * r, np.full(n + 1, z)]))
        xyz = np.vstack(cyl)
        if planar:
            planar_uv = 0.5 + xyz[:, :2] / (2 * planar)
        elif wrap:
            v = (xyz[:, 2] - xyz[:, 2].min()) / np.ptp(xyz[:, 2])
            planar_uv = np.c_[np.tile(np.linspace(0, 1, n + 1), len(cyl)), v]
        if axis is not None:
            xyz = xyz @ np.array(Vector((0, 0, 1)).rotation_difference(Vector(axis)).to_matrix()).T
        faces = []
        for j in range(len(cyl) - 1):
            for i in range(n):
                a = j * (n + 1) + i
                faces.append((a, a + 1, a + n + 2, a + n + 1))
        self.add(mat, xyz + center, faces, planar_uv)

    def rod(self, mat, a, b, r, n=10, bevel=0):
        line = np.subtract(b, a)
        length = np.linalg.norm(line)
        d = min(r * 0.6, bevel, length / 3)
        profile = [(0, r), (length, r)]
        if d:
            profile = [(0, 0.01), (0, r - d), (d, r), (length - d, r), (length, r - d), (length, 0.01)]
        self.lathe(mat, profile, n, a, line)

    def box(self, mat, center, size, angle=0):
        vertices = (
            np.array([[a, b, c] for c in (-1, 1) for a, b in [(-1, -1), (1, -1), (1, 1), (-1, 1)]])
            * size
            * 0.5
        )
        dx, dy = cos(angle), sin(angle)
        vertices = vertices @ np.array([[dx, dy, 0], [-dy, dx, 0], [0, 0, 1]])
        faces = [(i, (i + 1) % 4, 4 + (i + 1) % 4, i + 4) for i in range(4)]
        self.add(mat, vertices + center, faces + [(0, 3, 2, 1), (4, 5, 6, 7)], smooth=False)


def drum(name, center, inches, depth, bolts, tilt, lean=0, skin=clear):
    p = Part(name, center, tilt, lean)
    r, d = inches * 12.7, depth * 25.4
    p.lathe(blue, [(-d, r), (0, r)], 104, wrap=True)
    p.lathe(skin, [(-0.8, r + 1), (0, r), (0, 0.25)], 104, planar=r)
    kick = name == "Kick"
    p.lathe(ebony if kick else clear, [(-d, 0.3), (-d, r)], 80, planar=r)
    for end, k in [(0, 1), (-d, -1)]:

        def ring(m, zr, n=96):
            profile = [(end + k * z, r + a) for z, a in zr]
            p.lathe(m, profile[::k], n)

        if kick:
            p.lathe(blue, [(end - 16, r + 7), (end + 16, r + 7)], 96, wrap=True)
            ring(chrome, [(14, 8), (17, 7), (17, -1), (12, -1)])
        else:
            ring(rubber, [(-15, 2), (-10, 9), (-6, 10), (-5, 3), (-4, -2), (-1, -2)])
            ring(
                chrome,
                [
                    (-12, 7),
                    (-11, 12),
                    (-9, 13),
                    (-6, 13),
                    (-5, 8),
                    (-2, 6),
                    (5, 6),
                    (7, 5),
                    (9, 4),
                    (9, 1),
                    (8, -0.5),
                    (2, -1),
                    (-1, -0.6),
                ],
            )
            ring(satin, [(-5, 7), (-4, 7), (-2, 6)])
        for i in range(bolts):
            a = (i + 0.5) * 2 * pi / bolts

            def point(radius, h):
                return ((r + radius) * cos(a), (r + radius) * sin(a), end + h * k)

            # Starclassic lugs: black isolation pad, faceted chrome body,
            # tension rod, die-cast ear, washer and square tuning nut.
            p.box(rubber, point(1, -56), (6, 22, 43), a)
            p.lathe(
                chrome, [(-22, 2), (-20, 7), (-16, 10), (9, 10), (16, 8), (18, 3)], 8, center=point(9, -55)
            )
            p.rod(satin, point(13, -42), point(13, -4), 3.3, 8)
            p.rod(chrome, point(13, -44), point(13, -28), 5.2, 8)
            if kick:
                p.box(chrome, point(10, 6), (14, 23, 24), a)
                p.box(chrome, point(3, 17), (20, 24, 4), a)
            else:
                p.box(chrome, point(12, -7), (13, 16, 7), a)
                p.rod(chrome, point(14, -10), point(14, -4), 7.7, 10)
            p.rod(rubber, point(14, -4), point(14, -2), 6.5, 10)
            p.rod(chrome, point(14, -2), point(14, 2), 6, 10, 0.9)
            p.rod(chrome, point(14, 2), point(14, 8), 4.6, 4, 0.7)
    if not kick:
        # Brass grommet and oval maker's badge.
        y = -r - 1
        p.box(gold, (0, y, -d * 0.48), (52, 4, 24))
        p.box(rubber, (0, y - 2, -d * 0.48), (48, 1, 21))
        for radius, m in [(6.3, gold), (3.7, rubber)]:
            p.rod(m, (0, y, -d * 0.48), (0, y - 9 + radius * 0.5, -d * 0.48), radius, 12, 1)
        for x in [-15, 15]:
            p.box(gold, (x, y - 3, -d * 0.48), (10, 0.5, 0.9))
    p.finish()


def stand(p, x, y, z, base=220, foot=False):
    # Offset double-braced tripod legs with rubber caps.
    for a in [pi * 0.17, pi * 0.83, pi * 1.5]:
        for h in (-5, 5):
            end = (x + base * cos(a) - h * sin(a), y + base * sin(a) + h * cos(a), 24)
            p.rod(chrome, (x, y, 282), end, 4, 6)
        p.rod(satin, (x, y, 107), (x + 0.62 * base * cos(a), y + 0.62 * base * sin(a), 121), 5, 6)
        p.rod(rubber, (x + base * cos(a), y + base * sin(a), 30), (end[0], end[1], 1), 16, 10, 2)
    p.rod(chrome, (x, y, 66), (x, y, z * 0.72), 13, 12)
    p.rod(chrome, (x, y, z * 0.65), (x, y, z), 9.5, 12)
    for h in [106, 278, z * 0.68, z - 15]:
        p.rod(satin, (x, y, h - 8), (x, y, h + 11), 17, 12, 2)
        p.rod(chrome, (x, y, h), (x + 30, y, h), 4, 6)
        p.box(chrome, (x + 30, y, h), (5, 27, 8), 0.3)
    if foot:
        pedal(p, x, y)


def pedal(p, x, y):
    p.box(rubber, (x, y - 100, 10), (89, 279, 17))
    p.box(satin, (x, y - 107, 22), (71, 248, 9))
    p.box(rubber, (x, y - 107, 28), (59, 218, 5))
    for i in range(13):
        p.box(satin, (x, y - 22 - i * 15, 31), (45, 7, 3))


def cymbal(name, pos, r, tilt, lean, base):
    hihat = name == "Hat"
    stand_x, stand_y = base
    x, y, z = pos
    stand(rack, stand_x, stand_y, z - 191, 204, hihat)
    rack.rod(chrome, (stand_x, stand_y, z - 213), (x, y, z - 88), 8, 12)
    rack.rod(chrome, (x, y, z - 105), (x, y, z - 58 if hihat else z + 34), 5, 12)
    if hihat:
        rack.rod(rubber, (x, y, z - 97), (x, y, z - 66), 21, 18, 4)
        rack.rod(chrome, (x, y, z - 66), (x, y, z - 61), 25, 18, 1)
    else:
        rack.rod(rubber, (x, y, z - 13), (x, y, z - 4), 15, 14)
    for bottom in [True, False] if hihat else [False]:
        p = Part("Bottom" if bottom else name, (x, y, z - 60 if bottom else z), tilt, lean)
        sign = -1 if bottom else 1
        profile = []
        for rad in [1, 0.993, 0.84, 0.72, 0.57, 0.44, 0.34, 0.26, 0.235, 0.205, 0.145, 0.095, 0.050, 0.024]:
            bowl = max(0, rad - 0.23) * 0.094 + 0.041 * rad**3
            bell = 0.106 * (min(1, rad / 0.24) ** 2)
            profile.append((-r * (bowl + bell) * sign, r * rad))
        if hihat:
            profile = [(z * 0.74, a) for z, a in profile]
        profile.insert(0, (profile[0][0] - (2.2 if bottom else 1.4), r * 0.996))
        p.lathe(brass, profile, 100, planar=r)
        if hihat and not bottom:
            # The upper cymbal and its clutch ride the pull rod together.
            p.rod(chrome, (0, 0, -79), (0, 0, 182), 4.3, 14, 0.8)
            for low, high, radius, mat in [
                (-26, -15, 13, satin),
                (-15, 12, 17, felt),
                (12, 17, 16, chrome),
                (17, 25, 12, satin),
                (25, 29, 15, chrome),
                (29, 33, 14, rubber),
                (33, 51, 14, chrome),
                (51, 57, 10, satin),
                (178, 183, 4.5, rubber),
            ]:
                p.rod(mat, (0, 0, low), (0, 0, high), radius, 16, 1)
            p.rod(chrome, (0, 0, 41), (24, 3, 41), 5, 8)
            p.rod(chrome, (24, -5, 31), (24, 11, 51), 5, 8, 1)
        p.finish()
    if hihat:
        return
    rack.rod(felt, (x, y, z - 1), (x, y, z + 16), 15, 16, 1)
    rack.rod(chrome, (x, y, z + 15), (x, y, z + 19), 13, 16, 1)
    rack.rod(chrome, (x, y, z + 18), (x, y, z + 30), 7, 8, 1)
    for i in [-1, 1]:
        rack.rod(chrome, (x, y, z + 22), (x + 16 * i, y + 8 * i, z + 29), 4.4, 7, 1)


drum("Snare", (-168, 134, 691), 14, 5.5, 10, 6, 3, coated)
drum("Floor", (343, 94, 657), 16, 14, 8, 5, -4)
drum("Kick", (108, 345, 305), 22, 16, 10, 90, 0, batter)
drum("High", (-152, 491, 855), 10, 8, 6, 18, 7)
drum("Low", (165, 475, 875), 12, 9, 6, 17, -7)

rack = Part("Hardware")
cymbal("Hat", (-550, 95, 845), 178, 0, 0, (-550, 95))
cymbal("Crash", (-526, 535, 1031), 203, 10, 9, (-478, 652))
cymbal("China", (506, 663, 1033), 216, 9, -11, (581, 837))
cymbal("Ride", (648, 307, 866), 254, 11, -13, (739, 410))
# Three splayed floor tom legs, telescoping snare support and kick spurs.
for a in [0, 2.3, 4.2]:
    foot = (343 + cos(a) * 247, 94 + sin(a) * 247, 32)
    joint = (343 + cos(a) * 225, 94 + sin(a) * 225, 333)
    rack.rod(chrome, foot, joint, 8)
    rack.rod(chrome, joint, (joint[0], joint[1], 517), 7)
    rack.rod(satin, joint, (343 + cos(a) * 201, 94 + sin(a) * 201, 333), 15)
    rack.rod(rubber, foot, (foot[0], foot[1], 2), 14, 10, 3)
    rack.rod(satin, (-168, 134, 495), (-168 + cos(a) * 176, 134 + sin(a) * 176, 557), 7)
stand(rack, -168, 134, 507, 155)
for sign in [-1, 1]:
    rack.rod(satin, (108 + sign * 233, 686, 213), (108 + sign * 334, 735, 10), 11)
    rack.rod(rubber, (108 + sign * 323, 730, 31), (108 + sign * 341, 735, 1), 18, 12, 3)
    rack.rod(chrome, (6, 553, 680), (5 + sign * 147, 525, 724), 12)
    rack.rod(chrome, (6 + sign * 26, 553, 680), (6 + sign * 26, 553, 728), 19, 16, 3)
    rack.rod(satin, (108 + sign * 44, 245, 16), (108 + sign * 44, 245, 132), 11)
rack.rod(chrome, (6, 553, 528), (6, 553, 704), 16)
pedal(rack, 108, 245)
rack.rod(chrome, (55, 245, 132), (161, 245, 132), 8)
rack.finish()
beater = Part("Beater", (108, 245, 132), 13)
beater.rod(chrome, (0, 0, 0), (0, 0, 211), 4)
beater.rod(rubber, (0, -18, 199), (0, 9, 199), 24, 18, 3)
beater.rod(white, (0, 9, 199), (0, 28, 199), 22, 18, 3)
beater.finish()
for i in [-1, 1]:
    stick = Part("StickL" if i < 0 else "StickR", (i * 117, 102, 795), -67, -i * 14)
    stick.lathe(
        wood,
        [
            (-409, 0.1),
            (-408, 4.8),
            (-406, 6.3),
            (-402, 7.15),
            (-370, 7.15),
            (-115, 7.15),
            (-57, 5.5),
            (-21, 3.5),
            (-13, 3.42),
            (-10, 4.68),
            (-7, 5.24),
            (-4, 4.85),
            (-1, 3.27),
            (0, 0.1),
        ],
        18,
        wrap=True,
    )
    stick.finish()

out.mkdir(exist_ok=True, parents=True)
bpy.ops.export_scene.gltf(
    filepath=str(out / "tama.glb"),
    export_format="GLB",
    export_animations=False,
    export_yup=False,
    export_image_format="JPEG",
    export_jpeg_quality=93,
)
if os.getenv("GUITAR_BLEND_DIR"):
    dest = Path(os.environ["GUITAR_BLEND_DIR"]).resolve()
    dest.mkdir(parents=True, exist_ok=True)
    bpy.ops.object.camera_add(location=(0, -996, 1820))
    camera = bpy.context.object
    camera.rotation_euler = (Vector((0, 360, 800)) - camera.location).to_track_quat("-Z", "Y").to_euler()
    camera.data.clip_end = 6000
    camera.data.lens = 31
    scene.camera = camera
    scene.render.resolution_x = 1920
    scene.render.resolution_y = 960
    scene.world = bpy.data.worlds.new("Studio")
    scene.world.color = (0.38, 0.39, 0.41)
    bpy.ops.object.light_add(type="AREA", location=(-450, -550, 2650))
    light = bpy.context.object
    light.data.energy = 7000000
    light.data.size = 1260
    scene.render.engine = "CYCLES"
    scene.cycles.samples = 24
    for area in bpy.context.screen.areas:
        if area.type == "VIEW_3D":
            space = area.spaces.active
            space.clip_end = 6000
            space.region_3d.view_distance = 1800
            space.region_3d.view_location = (0, 360, 805)
            space.region_3d.view_rotation = camera.rotation_euler.to_quaternion()
            space.region_3d.view_perspective = "CAMERA"
            space.overlay.show_overlays = False
            space.shading.type = "MATERIAL"
    bpy.ops.file.pack_all()
    bpy.ops.wm.save_as_mainfile(filepath=str(dest / "TAMA.blend"), compress=True)
