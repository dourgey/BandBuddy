"""All dimensions are mm. +Y is the treble side to match the player's tablature."""

from math import cos, pi, sin
import numpy as np


def outline(start, *spans):
    pts = [np.array(start, float)]
    for span in spans:
        if len(span) == 2:
            pts.append(np.array(span))
        else:
            a, (b, c, d) = pts[-1], np.reshape(span, (3, 2))
            n = int(max(5, np.linalg.norm(a - d) / 4))
            for t in np.linspace(0, 1, n + 1)[1:]:
                pts.append(
                    a * (1 - t) ** 3 + 3 * b * t * (1 - t) ** 2 + 3 * c * t * t * (1 - t) + d * t**3
                )
    pts = np.array(pts)
    if np.linalg.norm(pts[-1] - pts[0]) < 1e-3:
        pts = pts[:-1]
    x, y = pts.T
    return pts if (x @ np.roll(y, -1)) > (y @ np.roll(x, -1)) else pts[::-1]


def rounded(x, y, w, h, r, angle=0, n=5):
    r = min(r, w / 2 - 0.001, h / 2 - 0.001)
    a = np.linspace(0, pi / 2, n)
    q = np.arange(4) * pi / 2
    u = w / 2 - r
    v = h / 2 - r
    pts = np.stack(
        [
            np.repeat([u, -u, -u, u], n) + r * np.cos(q[:, None] + a).ravel(),
            np.repeat([v, v, -v, -v], n) + r * np.sin(q[:, None] + a).ravel(),
        ],
        1,
    )
    return pts @ np.array([[cos(angle), sin(angle)], [-sin(angle), cos(angle)]]) + [x, y]


def inset(pts, d):
    tangent = np.roll(pts, -1, 0) - pts
    t = tangent / np.linalg.norm(tangent, axis=1)[:, None]
    s = t + np.roll(t, 1, 0)
    return pts + 2 * d * np.stack([-s[:, 1], s[:, 0]], 1) / np.maximum(0.1, (s * s).sum(1))[:, None]


def fret(L, i):
    return L * (1 - 2 ** (-i / 12))


def board_width(x, L):
    return 42.5 + x / L * 19.0


# Bézier profiles from front-view landmark measurements. X distances use the
# nut-to-saddle scale, with a separate transverse calibration to remove foreshortening.
LP = outline(
    (379, -26),
    (379, -80, 404, -116.5, 447, -116.5),
    (478, -116.5, 504, -90, 527, -90),
    (564, -90, 592, -163, 679, -163),
    (759, -163, 813, -94, 813, 0),
    (813, 94, 759, 163, 679, 163),
    (592, 163, 564, 90, 527, 90),
    (504, 90, 478, 115.6, 447, 115.6),
    (429, 115.6, 422, 110.5, 422, 104),
    (422, 93, 449, 90, 449, 61),
    (449, 42, 437, 28, 413, 28),
    (379, 27),
)
TELE = outline(
    (394, -27),
    (404, -39, 378, -55, 378, -94),
    (378, -130, 401, -142, 433, -142),
    (475, -142, 501, -116.6, 532, -116.6),
    (579, -116.6, 634, -169, 696, -169),
    (764, -169, 799, -125, 803, -75),
    (805, -53, 806, -25, 806, 0),
    (806, 25, 805, 53, 803, 75),
    (799, 125, 764, 169, 696, 169),
    (631, 169, 577, 116.6, 532, 116.6),
    (501, 116.6, 475, 140.5, 433, 140.5),
    (408, 140.5, 386, 130, 386, 115),
    (386, 94, 405, 98, 426, 88),
    (444, 80, 454, 67, 454, 51),
    (454, 38, 447, 32, 434, 27),
    (394, 26),
)
LP_HEAD = outline(
    (-3, -21.25),
    (-16, -21, -26, -26, -33, -35),
    (-71, -32, -110, -33, -148, -39.3),
    (-146, -23, -155, -14, -155, -7),
    (-155, -3, -154, -2, -153, 0),
    (-154, 2, -155, 3, -155, 7),
    (-155, 14, -146, 23, -148, 39.3),
    (-110, 33, -71, 32, -33, 35),
    (-26, 26, -16, 21, -3, 21.25),
)
TELE_HEAD = outline(
    (-3, -21.25),
    (-10, -24, -10, -35, -25, -31.5),
    (-142, 7.5),
    (-149, 10, -154, 14, -154, 23),
    (-154, 33, -146, 41, -135, 41),
    (-120, 41, -116, 30, -110, 30),
    (-104, 30, -97, 37.3, -81, 37.3),
    (-54, 37.3, -50, 21, -3, 21.25),
)
LP_GUARD = outline(
    (436, 28),
    (451, 39, 451, 54, 461, 58),
    (585, 108),
    (607, 118, 618, 115, 615, 93),
    (612, 74, 612, 61, 612, 46.4),
    (566, 46.4),
    (566, 29.8),
    (510, 29.8),
    (510, 46.4),
    (462, 46.4),
    (462, 28),
)
TELE_GUARD = outline(
    (411, -28),
    (416, -59, 475, -87, 540, -87),
    (566, -87, 588, -83, 588, -74),
    (588, -45),
    (579, -45),
    (576, -45, 575, -42, 575, -39),
    (575, 41),
    (575, 45, 576, 47, 579, 47),
    (588, 47),
    (588, 79),
    (566, 79, 566, 113, 588, 113),
    (588, 123),
    (588, 129, 585, 129, 580, 127),
    (534, 107, 514, 105, 485, 119),
    (439, 141, 391, 134, 391, 115),
    (391, 102, 407, 103, 427, 92),
    (446, 82, 458, 67, 458, 51),
    (458, 43, 456, 38, 448, 28),
    (469, 28),
    (473, 28, 475, 26, 475, 22),
    (475, -22),
    (475, -26, 473, -28, 469, -28),
)
LP_PEGS = [(-55 - 31.5 * i, sign * (19 + i * 1.4)) for sign in (-1, 1) for i in range(3)]
TELE_PEGS = [(-34 - 20 * i, -20 + 6.72 * i) for i in range(6)]
LP_KNOBS = [(650, 118), (676, 71), (709, 115), (735, 71)]
LP_SWITCH = (439, -76)
LP_PICKUPS = [486, 590]
LP_TAIL = 667
LP_SCREWS = [(452, 35.2), (582, 82)]
TELE_SCREWS = [(421, -37), (581, -76), (580, 63), (580, 119), (402, 115)]
TELE_NECK = 485
TELE_BRIDGE = 624
TELE_CONTROL = (655, 96)

# (x minimum, x maximum, y minimum, y maximum) in model space per texture
RECT = {
    "body": (367, 848, -180, 180),
    "board": (-2, 476, -32, 32),
    "decals": (416, 768, -101, 139),
    "head": (-186, 6, -52, 52),
    "guard": (380, 632, -150, 150),
    "metal": (0, 96, 0, 96),
}
