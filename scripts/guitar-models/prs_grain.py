"""Original flame-maple, rosewood and inlay maps. No product photos or wear masks."""

from math import cos, sin, pi
import cv2
import numpy as np
from scipy.spatial import Delaunay
from scipy.interpolate import CubicSpline

import shapes as s
import surfaces as materials
from surfaces import Finish
from prs import BODY, HEAD, TRUSS, BIRDS, PEG_X, PEG_Y, SWITCH, KNOBS, PICKUPS, L


def carve(a):
    edge = s.inset(BODY, 1.45)
    xs, ys = np.meshgrid(np.arange(348, 788, 3), np.arange(-162, 163, 3))
    xy = np.stack([xs.ravel(), ys.ravel()], axis=1)
    mask = a.mask(edge)
    margin = cv2.distanceTransform(mask.astype("uint8"), cv2.DIST_L2, 5) / a.p

    def samples(field, coords):
        cols, rows = a.xy(coords).T
        return field[rows, cols]

    pts = np.vstack([edge, xy[samples(margin, xy) > 1.7]])
    faces = Delaunay(pts).simplices
    outline = edge.astype("float32")
    keep = [cv2.pointPolygonTest(outline, p, False) >= 0 for p in pts[faces].mean(1)]
    # A recurve on the outer lip and a raised, polished violin carve. The
    # contour pinches more tightly into the scooped cutaway on the high side.
    relief = cv2.GaussianBlur(margin, (0, 0), a.p * 5)
    # Violin carve recedes more gradually around the large bout. It is
    # sharpest at the horns and eases into the flanks of the lower bout.
    waist = np.exp(-(((a.x - 487.0) / 96.0) ** 2))
    falloff = 91.0 - 20.0 * waist + 0.045 * a.y + 6.0 * np.sin(a.x / 39.0 + a.y / 108.0)
    t = np.clip((relief - 5.0) / falloff, 0, 1.0)
    z = -14.4 + 10.5 * (3 * t**2 - 2 * t**3)
    z -= (0.13 + 0.52 * waist) * np.exp(-(((relief - 13.0) / 11.0) ** 2))
    z -= 5.7 * np.exp(-(((a.x - 437.0) / 14.0) ** 2) - ((a.y - 54.0) / 33.0) ** 2)
    for x, y in (*KNOBS, SWITCH):
        z -= 2.55 * np.exp(-((np.hypot(a.x - x, a.y - y) / 16.0) ** 4))
    depth = samples(z, pts)
    depth[: len(edge)] = -14.4
    np.savez(
        materials.tmpdir / "prs.npz",
        xyz=np.c_[pts, depth],
        faces=faces[keep],
        controls=np.array([samples(z, [p])[0] for p in (*KNOBS, SWITCH)]),
    )
    return margin


def flame():
    a = Finish("burst", 4)
    d = carve(a)
    x, y = a.x, a.y
    # Build individual flame crests on the two halves of a bookmatched
    # blank. Curvature, width, spacing and where fibers thin out all vary.
    u = np.abs(y)
    rng = np.random.default_rng(585)
    warp = a.noise(41, 47) * 1.42 + a.noise(13, 19) * 0.61 + a.noise(4.5, 5.4) * 0.33
    warp += 0.23 * a.noise(2.8, 1.8)
    matched = x + u * 0.065 + 2.8 * np.sin(x / 27.0 + u / 48.0) + warp
    crests = np.zeros_like(warp)
    center = 353.0
    while center < 804.0:
        width = rng.uniform(1.48, 3.66)
        peak = center + rng.normal(0.0, 0.018) * u + rng.uniform(0.0, 0.016) * y
        local = slice(*np.searchsorted(x[0], (center - 41, center + 24)))
        t = (matched[:, local] - peak) / width
        t += 0.23 * np.sign(y)
        light = np.exp(-(((t - 1.25) / 1.25) ** 2))
        core = np.exp(-(((t + 0.15) / 0.67) ** 2))
        crests[:, local] += rng.uniform(0.61, 1.34) * (0.87 * light - 1.31 * core)
        center += rng.triangular(5.6, 8.6, 15.3)
    # The broad lower bout has much less curl. Diffuse streaks and isolated
    # dark fiber clusters persist after the chatoyant pattern has faded.
    tail = np.clip((x - 591.0 - u * 0.32 + a.noise(21, 42) * 14.0) / 78.0, 0, 1.0)
    contrast = np.clip(0.9 + a.noise(33, 34) * 0.35 + a.noise(7.2, 12) * 0.24, 0.12, 1.39)
    contrast *= (1.0 - tail * 0.97) * np.clip(0.56 + u / 113.0, 0.56, 1.0)
    stripes = (crests + a.noise(2.24, 22) * 0.4) * contrast
    wisps = a.noise(1.2, 25) * 0.78 + a.noise(2.0, 9) * 0.29 + a.noise(0.41, 2.2) * 0.19
    fibers = a.noise(19, 0.32) * 5.1 + a.noise(0.29) * 5.2 + a.noise(57, 2.7) * 4.1
    fibers -= np.clip(wisps - 0.49, 0.0, 2.0) ** 1.4 * (14.0 + 21.0 * tail)
    fibers += 6.0 * a.noise(2.5, 21.0)
    face = np.clip(0.45 + a.noise(48, 22) * 0.074 - y / 390.0 - (x - 570) / 488.0, 0.12, 0.91)
    # Honey-orange center to deep red aniline at the rim. Denser staining
    # towards the end grain at the tail block.
    a.rgb = (
        np.array([174.0, 46.0, 4.0])
        + face[..., None] * [84, 72, 16]
        + stripes[..., None] * [43, 35, 8]
        + fibers[..., None] * [1.12, 0.82, 0.36]
    ).astype(np.float32)
    a.layer(
        np.exp(-(((d - 13.0) / 17.0) ** 2)) * 0.83,
        np.array([153, 8, 4]) + stripes[..., None] * [31, 9, 3] + fibers[..., None] * [0.62, 0.25, 0.12],
    )
    a.layer(np.exp(-d / 9.4), np.array([23, 1, 1]) + fibers[..., None] * 0.3)
    end = np.clip((x - 662) / 133.0, 0, 1) ** 1.66
    a.layer(end * np.exp(-d / 84.0) * 0.83, np.array([38, 4, 2]) + fibers[..., None] * 0.5)
    a.layer(np.exp(-np.abs(y) * 6.0) * 0.14, [107, 28, 7])
    for px in PICKUPS:
        a.shadow(s.rounded(px, 0, 45, 89, 4), 0.77, 1.9)
    a.shadow(s.rounded(636, 0, 23, 98, 10), 0.85, 3.1)
    a.shadow(s.rounded(451, 0, 64, 58, 4), 0.85, 2.7)
    for cx, cy in (*KNOBS, SWITCH):
        radius = 13.4 if (cx, cy) != SWITCH else 8.3
        a.shadow(s.rounded(cx, cy, 2 * radius, 2 * radius, radius, n=9), 0.76, 3.2)
    rough = 0.222 - stripes * 0.015 + a.noise(18.0, 1.0) * 0.008 + 0.065 * np.exp(-d / 21.0)
    a.save((rough, rough * 0), BODY, quality=91)


def grain(a, base):
    x, y = a.x, a.y
    river = y + a.noise(121, 35) * 2.1 + a.noise(31, 18) * 0.28
    fine = a.noise(0.18) * 5.4 + a.noise(28, 0.45) * 5.0
    bands = np.sin(river * 0.93 + 0.52 * np.sin(river * 1.01) + 0.25 * np.sin(x / 21.0))
    pores = np.maximum(a.noise(4, 0.17) - 0.6, 0.0) ** 1.5
    t = 9 * a.noise(54, 3.2) + 6.5 * bands + a.noise(11, 0.71) * 5.7 + fine - 21 * pores
    a.rgb = (np.array(base) + t[:, :, None] * [1.0, 0.83, 0.68]).astype(np.float32)


def board():
    a = Finish("birds", 8)
    grain(a, [110, 59, 39])
    shell = a.noise(2.7) * 0.6 + a.noise(1.2) * 0.24 + a.noise(0.25) * 0.18
    pearl = np.array([224, 226, 218]) + shell[..., None] * [16, 14, 11]
    pearl[:, :, 2] += a.noise(2.2) * 8
    rough = np.clip(0.44 + a.noise(24, 2) * 0.029 + a.noise(2, 0.18) * 0.062, 0.29, 0.65)
    for fret, pts in BIRDS.items():
        lo, hi = s.fret(L, fret - 1), s.fret(L, fret)
        x = (lo + hi) / 2
        wing = {
            3: 16.8,
            5: 16.5,
            7: 15.3,
            9: 14.8,
            12: 16.3,
            15: 14.0,
            17: 11.5,
            19: 10.0,
            21: 10.0,
            24: 10.2,
        }[fret]
        scale = min(12.9, hi - lo - 3.1)
        outline = np.array([(x + v * scale / 100.0, u * wing / 100.0) for u, v in [*pts, pts[0]]])
        # Centripetal parameterization keeps the tight turns of the beak
        # and the fingered wing tips distinct from the long leading edge.
        dist = np.r_[0, np.sqrt(np.linalg.norm(np.diff(outline, axis=0), axis=1)).cumsum()]
        stroke = CubicSpline(dist, outline, bc_type="periodic")
        path = stroke(np.linspace(0, dist[-1], 450, endpoint=False))
        mask = a.mask(path)
        a.layer(cv2.dilate(mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))), [54, 26, 19])
        a.layer(
            cv2.dilate(mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))),
            np.array([223, 192, 133]) + shell[..., None] * [15, 17, 17],
        )
        a.layer(mask, pearl)
        rough[mask > 0] = 0.29
    for fret in range(25):
        center = s.fret(L, fret)
        a.layer(np.exp(-(((a.x - center) / 1.64) ** 2)) * 0.53 + a.y * 0, [24, 11, 9])
    a.save((rough, rough * 0), quality=93)


def head():
    a = Finish("veneer", 9)
    grain(a, [123, 61, 36])
    a.shadow(TRUSS, 0.9, 1.25)
    for x, y in zip(PEG_X, PEG_Y):
        for side in (-1, 1):
            a.shadow(s.rounded(x, side * y, 13, 13, 6.5), 0.82, 1.8)
    # Flowing silver signature, drawn as a pen stroke down the center.
    decal = np.zeros((a.h, a.w), np.uint8)

    def pen(pts, width=0.64):
        line = a.xy([(-57 - u * 1.09, v * 0.78) for u, v in pts])
        cv2.polylines(decal, [line], False, 255, round(a.p * width), lineType=cv2.LINE_AA)

    pen(
        [
            (0, -11),
            (6, -13),
            (11, -10),
            (15, -3),
            (17, 3),
            (14, 7),
            (11, 8),
            (8, 7),
            (7, 5),
            (8, 2),
            (11, 1),
            (14, 3),
            (15, 5),
            (15, 9),
        ]
    )
    pen([(5, 7), (8, 3), (11, -3), (18, -10), (31, -14)])
    pen(
        [
            (10, -3),
            (15, -5),
            (18, -1),
            (16, 2),
            (15, 0),
            (19, -6),
            (20, 0),
            (23, -7),
            (27, -14),
            (30, -15),
            (29, -11),
            (22, -3),
            (22, 2),
            (26, 0),
            (28, -4),
            (30, -4),
            (29, -2),
            (27, -1),
            (29, 2),
            (32, 1),
        ]
    )
    pen(
        [
            (27, 9),
            (31, 1),
            (37, -9),
            (40, -13),
            (37, -14),
            (32, -11),
            (31, -7),
            (32, -4),
            (37, -4),
            (40, -6),
            (36, -5),
            (35, -1),
            (38, 3),
            (42, 0),
            (44, -4),
            (42, -4),
            (41, -1),
            (42, 1),
            (44, 2),
            (46, -2),
            (48, -4),
            (47, -1),
            (46, 1),
        ]
    )
    pen(
        [
            (46, -14),
            (42, -9),
            (49, -4),
            (52, -1),
            (51, 4),
            (46, 6),
            (38, 8),
            (35, 7),
            (40, 6),
            (49, 0),
            (51, -4),
            (51, 1),
            (55, -4),
            (54, 0),
            (59, -5),
        ]
    )
    pen(
        [
            (57, 0),
            (60, -6),
            (61, -10),
            (60, -1),
            (62, 0),
            (63, -6),
            (64, -9),
            (63, -1),
            (64, 1),
            (67, -2),
            (69, -1),
            (65, 3),
        ]
    )
    pen([(49, -6), (54, -7), (67, -7)], 0.49)
    a.layer(decal.astype(np.float32) / 255, [239, 232, 212])
    a.save(contour=HEAD, quality=96)
    t = Finish("truss", 14)
    t.color([21, 19, 20], t.noise(0.18) * 2.2)
    t.text("McCARTY", "GARA", (-23.0, 0.0), (32.4, 6.5), 180, [243, 230, 211])
    t.save(quality=95)


def controls():
    a = Finish("pots", 9)
    a.color([42, 17, 6], a.noise(0.4) * 2)
    for (x, y), rotation in zip(KNOBS, [0.76, 2.14]):
        r = np.hypot(a.x - x, a.y - y)
        t = np.arctan2(a.y - y, a.x - x)
        glow = np.exp(-(((r - 9.1) / 2.55) ** 2))
        shine = np.maximum(0, np.cos(t + rotation)) ** 3
        a.layer(
            17 - r,
            np.array([64, 19, 5])
            + glow[..., None] * [74, 45, 12]
            + np.sin(56 * t)[..., None] * 9
            + shine[..., None] * [46, 35, 21],
        )
        for i in range(11):
            angle = rotation + 2 * pi * i / 12.5
            a.text(
                str(i),
                "arialbd",
                (x + 11.7 * cos(angle), y + 11.7 * sin(angle)),
                (3.0 if i == 10 else 1.86, 2.7),
                90 + angle * 180 / pi,
                [242, 193, 107],
            )
    a.save(quality=94)


def generate(folder):
    materials.tmpdir = folder
    materials.rng = np.random.default_rng(2014)
    flame()
    board()
    head()
    controls()
