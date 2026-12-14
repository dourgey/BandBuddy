"""Shared Blender mesh batches and millimetre-scale instrument hardware primitives."""

import sys
from math import pi
from pathlib import Path
import bpy
import numpy as np
import shapes as s

tmpdir = Path(sys.argv[-2])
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
