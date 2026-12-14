"""Build the JEM7VP via the local Blender executable. No photo textures or web dependencies."""

from math import pi, sin, cos
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

import numpy as np
import shapes as s


# Landmark grid of the Ibanez WH front elevation. Scale fitted to all 24 frets.
# https://www.ibanez.com/cn/products/detail/jem7vp_1p_01.html
def X(u):
    return (2025.6 - u) / 2.45035


def Y(v):
    return (v - 432) / 2.445


def outline(start, *spans):
    p = s.outline(start, *spans)
    return np.stack([X(p[:, 0]), Y(p[:, 1])], axis=1)[::-1].copy()


body = outline(
    (115, 437),
    (107, 242, 157, 141, 255, 85),
    (327, 43, 403, 48, 478, 77),
    (582, 116, 668, 165, 742, 165),
    (834, 165, 947, 103, 1049, 105),
    (1120, 104, 1182, 133, 1204, 165),
    (1212, 177, 1208, 193, 1192, 193),
    (1110, 188, 1040, 195, 989, 234),
    (948, 264, 938, 306, 979, 342),
    (1004, 363, 1007, 368, 1007, 380),
    (1007, 490),
    (968, 493, 920, 496, 879, 520),
    (819, 554, 839, 620, 885, 665),
    (932, 708, 984, 713, 1053, 709),
    (1059, 709, 1059, 714, 1052, 722),
    (1016, 762, 939, 775, 848, 741),
    (783, 717, 753, 691, 704, 692),
    (648, 692, 595, 733, 529, 761),
    (412, 811, 304, 824, 221, 776),
    (127, 722, 115, 641, 115, 437),
)
grip = outline(
    (661, 230),
    (661, 209, 681, 194, 702, 209),
    (715, 218, 721, 201, 737, 201),
    (755, 200, 758, 218, 771, 217),
    (786, 216, 792, 194, 819, 203),
    (839, 211, 845, 182, 867, 188),
    (892, 194, 902, 223, 880, 243),
    (836, 294, 661, 294, 661, 230),
)[::-1].copy()
guard = outline(
    (457, 276),
    (456, 264, 462, 254, 476, 258),
    (620, 298, 811, 360, 907, 279),
    (901, 303, 901, 335, 927, 365),
    (909, 493),
    (792, 521, 805, 624, 857, 664),
    (886, 691, 936, 726, 1024, 725),
    (992, 759, 920, 765, 818, 722),
    (751, 694, 717, 660, 628, 699),
    (504, 755, 418, 794, 349, 768),
    (328, 759, 320, 734, 354, 712),
    (412, 676, 450, 610, 464, 544),
    (486, 544),
    (486, 320),
    (463, 320),
    (457, 276),
)
head = outline(
    (2037, 383),
    (2090, 383, 2096, 368, 2116, 343),
    (2120, 338, 2126, 340, 2130, 341),
    (2466, 448),
    (2475, 451, 2469, 463, 2470, 474),
    (2471, 493, 2509, 519, 2497, 525),
    (2494, 527, 2490, 526, 2484, 526),
    (2359, 516, 2260, 507, 2152, 533),
    (2148, 534, 2144, 532, 2141, 529),
    (2105, 487, 2086, 486, 2037, 484),
)
cover = outline((2099, 394), (2156, 410), (2185, 450), (2183, 454), (2099, 477))
screws = [
    (471, 272),
    (707, 325),
    (887, 311),
    (827, 522),
    (969, 738),
    (802, 699),
    (650, 676),
    (509, 738),
    (345, 750),
    (470, 565),
]
pots = [(510, 605), (395, 735)]
rects = dict(
    vine=(805, 2030, 352, 512),
    pearl=(300, 1050, 240, 790),
    serial=(2010, 2520, 320, 550),
    shade=(85, 1230, 37, 823),
    dials=(340, 555, 556, 780),
)
for part, (a, b, c, d) in rects.items():
    s.RECT[part] = (X(b), X(a), Y(c), Y(d))


def triangulate(tmpdir):
    from scipy.spatial import Delaunay
    from cv2 import pointPolygonTest

    rim, hole = s.inset(body, 1.65), s.inset(grip, 3.24)
    a, b = rim.astype("float32"), hole.astype("float32")

    def valid(pt, margin=0):
        return pointPolygonTest(a, pt, True) >= margin and pointPolygonTest(b, pt, True) <= -margin

    grid = [
        (float(i), float(j))
        for i in range(330, 785, 6)
        for j in range(-154, 154, 6)
        if valid((float(i), float(j)), 2)
    ]
    uv = np.vstack([rim, hole, grid])
    faces = [f for f in Delaunay(uv).simplices if valid(tuple(uv[f].mean(axis=0)))]
    np.savez(tmpdir / "surface.npz", uv=uv, faces=faces)


def textures(tmpdir):
    import cv2
    from PIL import Image, ImageFont, ImageDraw

    rng = np.random.default_rng(707)

    def canvas(name, scale, color):
        nonlocal im, xy, noise, save, thick
        x, x1, y, y1 = rects[name]
        h, w = int((y1 - y) * scale), int((x1 - x) * scale)

        def xy(points):
            return np.round((np.array(points) - [x, y]) * scale).astype(np.int32)

        def thick(q):
            return max(1, int(round(scale * q)))

        def noise(dx, dy=None):
            return cv2.resize(
                rng.standard_normal(
                    (max(1, int(h / ((dy or dx) * scale))), max(1, int(w / (dx * scale))))
                ).astype("float32"),
                (w, h),
                interpolation=cv2.INTER_CUBIC,
            )

        def save():
            cv2.imwrite(
                str(tmpdir / (name + ".jpg")),
                np.clip(im[::-1, ::-1, ::-1], 0, 255).astype("uint8"),
                [cv2.IMWRITE_JPEG_QUALITY, 95],
            )

        im = np.zeros((h, w, 3), np.float32) + np.array(color, "float32")

    def draw_curve(color, width, start, *curves):
        pts = [np.array(start)]
        for curve in curves:
            a = pts[-1]
            b, c, d = np.reshape(curve, (3, 2))
            for t in np.linspace(0.04, 1, 25):
                pts.append(a * (1 - t) ** 3 + 3 * b * t * (1 - t) ** 2 + 3 * c * t * t * (1 - t) + d * t**3)
        if width:
            cv2.polylines(im, [xy(pts)], False, color, thick(width))
        else:
            cv2.fillPoly(im, [xy(pts)], color)
        return np.asarray(pts)

    def words(t, face, center, size, angle, rgb):
        nonlocal im
        try:
            f = ImageFont.truetype("C:/Windows/Fonts/" + face + ".ttf", 144)
        except OSError:
            f = ImageFont.truetype("DejaVuSans-Bold.ttf", 144)
        img = Image.new("L", (1350, 300))
        ImageDraw.Draw(img).text((50, 25), t, fill=255, font=f)
        img = img.crop(img.getbbox()).resize(tuple(thick(i) for i in size))
        img = img.rotate(angle, expand=True, resample=Image.Resampling.BICUBIC)
        i, j = xy([center])[0] - np.array(img.size) // 2
        area = im[j : j + img.height, i : i + img.width, :]
        mask = np.array(img)[:, :, None] / 255.0
        area[:] = area * (1 - mask) + np.array(rgb) * mask

    im = xy = noise = save = thick = None
    canvas("vine", 3, (28, 25, 24))
    im += (noise(55, 1.4) * 2.7 + noise(5, 0.45) * 2 + noise(160, 0.5) * 2 + noise(80, 9) * 2)[:, :, None]
    pale, shell = (170, 175, 180), (126, 144, 140)
    stem = draw_curve(
        (177, 146, 98),
        1.65,
        (818, 437),
        (887, 393, 944, 386, 997, 393),
        (1118, 406, 1153, 477, 1251, 468),
        (1336, 465, 1377, 401, 1475, 403),
        (1559, 401, 1603, 457, 1692, 462),
        (1796, 462, 1836, 405, 1978, 416),
    )

    # Short, tapering spurs grow out from the main stem at the base of each
    # fret's inlay. Use the stem itself for continuity across fret boundaries.
    def branch(u, x, y):
        v = np.interp(u, stem[:, 0], stem[:, 1])
        draw_curve(
            (156, 127, 82),
            0.72,
            (u, v),
            (u + 0.45 * (x - u), v + 0.04 * (y - v), u + 0.78 * (x - u), v + 0.56 * (y - v), x, y),
        )

    for u, x, y in [
        (1950, 1988, 450),
        (1842, 1818, 434),
        (1554, 1526, 435),
        (1249, 1253, 456),
        (1146, 1122, 460),
        (1018, 1048, 410),
    ]:
        branch(u, x, y)

    # Carry each spur into the rolled leaf, rather than stopping at its
    # pointed cusp. The fine inner rib keeps the tip connected in mipmaps.
    rib = (167, 140, 94)
    v5 = np.interp(1631, stem[:, 0], stem[:, 1])
    draw_curve(rib, 1.08, (1631, v5), (1644, v5, 1654, 449, 1656, 440))
    draw_curve(rib, 1.02, (1638, 471), (1650, 452, 1682, 449, 1682, 423))
    draw_curve(rib, 0.87, (1656, 440), (1662, 437, 1664, 430, 1665, 425))
    v9 = np.interp(1417, stem[:, 0], stem[:, 1])
    draw_curve(rib, 1.08, (1417, v9), (1430, v9 - 2, 1431, 424, 1431, 430), (1435, 457, 1423, 474, 1412, 477))

    # Broad mother-of-pearl florets alternate with narrow abalone leaves.
    def flower(x, y, dx, dy, flip=1):
        def petal(start, *spans):
            def coord(a, b):
                return x + dx * a, y + dy * b * flip

            draw_curve(
                pale, 0, coord(*start), *[np.ravel([coord(*p) for p in np.reshape(q, (3, 2))]) for q in spans]
            )

        petal(
            (0, 0.05),
            (0.18, -0.04, 0.23, -0.28, 0.07, -0.51),
            (-0.25, -0.94, -0.32, -0.46, -0.85, -1),
            (-0.66, -0.22, -0.10, -0.80, 0, 0.05),
        )
        petal((0.03, -0.45), (0.29, -0.74, 0.64, -0.68, 0.82, -0.43), (0.46, -0.62, 0.36, -0.22, 0.03, -0.45))
        petal((-0.33, 0.20), (0.44, -0.19, 0.10, 0.04, 0.50, 0.44), (0.20, 0.37, 0.14, 0.39, -0.07, 0.26))
        petal(
            (-0.28, -0.15), (0.10, -0.13, -0.06, 0.60, -0.73, 0.73), (0.09, 0.80, 0.43, -0.01, -0.28, -0.15)
        )
        petal((-0.34, 0.14), (-0.71, 0.27, -0.75, 0.25, -0.81, 0.55), (-0.57, 0.30, -0.58, 0.59, -0.34, 0.14))

    flower(1989, 450, 30, 34, -1)
    flower(1818, 434, 35, 47)
    flower(1526, 435, 27, 49, -1)
    flower(1122, 460, 17, 27, -1)
    draw_curve(
        pale,
        0,
        (1638, 472),
        (1727, 429, 1663, 345, 1640, 417),
        (1662, 415, 1657, 363, 1680, 412),
        (1697, 446, 1637, 448, 1638, 472),
    )
    draw_curve(pale, 0, (1634, 440), (1675, 456, 1660, 411, 1666, 428), (1662, 433, 1648, 445, 1634, 440))
    draw_curve(pale, 0, (1638, 451), (1661, 460, 1660, 488, 1685, 482), (1661, 488, 1652, 474, 1638, 451))
    draw_curve(
        pale,
        0,
        (1431, 430),
        (1439, 502, 1372, 474, 1394, 448),
        (1409, 430, 1416, 478, 1424, 445),
        (1405, 424, 1373, 453, 1387, 472),
        (1410, 497, 1437, 480, 1431, 430),
    )
    draw_curve(pale, 0, (1426, 464), (1399, 494, 1411, 471, 1421, 483), (1410, 499, 1403, 474, 1426, 464))
    draw_curve(
        pale,
        0,
        (1241, 466),
        (1277, 444, 1264, 420, 1241, 404),
        (1263, 405, 1267, 426, 1267, 442),
        (1265, 458, 1249, 461, 1241, 466),
    )
    draw_curve(pale, 0, (1246, 385), (1231, 400, 1256, 423, 1267, 396), (1255, 401, 1251, 392, 1246, 385))
    draw_curve(
        pale,
        0,
        (1048, 410),
        (1057, 447, 1039, 456, 1056, 461),
        (1037, 457, 1031, 436, 1049, 420),
        (1045, 460, 1075, 438, 1048, 410),
    )
    for i, (spur, a, b, c, d) in enumerate(
        [
            (1866, 1883, 422, 1908, 440),
            (1707, 1721, 454, 1746, 430),
            (1567, 1581, 440, 1605, 464),
            (1442, 1453, 415, 1478, 442),
            (1382, 1395, 415, 1416, 384),
            (1320, 1342, 435, 1361, 403),
            (1280, 1294, 456, 1307, 425),
            (1233, 1243, 472, 1267, 489),
            (1182, 1193, 459, 1219, 432),
            (1146, 1159, 458, 1172, 482),
            (1101, 1114, 417, 1137, 399),
            (1060, 1077, 418, 1092, 446),
            (1021, 1038, 396, 1061, 383),
            (958, 973, 402, 991, 420),
            (907, 920, 412, 934, 436),
            (838, 851, 438, 848, 469),
            (834, 846, 410, 846, 389),
        ]
    ):
        branch(spur, a, b)
        t = np.array([a, b])
        u = np.array([c, d])
        v = np.array([b - d, c - a], float)
        v *= (4.6 + i % 3) * (-1 if i % 2 else 1) / np.linalg.norm(v)
        draw_curve(
            shell,
            0,
            t,
            np.r_[t + 0.46 * (u - t) + v, t + 0.51 * (u - t) - v * 0.24, u],
            np.r_[u - 0.47 * (u - t) - v * 0.85, t + 0.32 * (u - t) - v * 0.75, t],
        )
        draw_curve(
            (72, 81, 74),
            0.42,
            t,
            np.r_[t + 0.33 * (u - t) + v * 0.25, t + 0.4 * (u - t) - v * 0.1, t + 0.76 * (u - t) - v * 0.22],
        )
    nacre = im[:, :, 0] > 90
    ratio = 1 + (0.105 * noise(11, 9) + 0.065 * noise(17, 2) + 0.023 * noise(1.4))[:, :, None]
    ratio = ratio + np.stack([noise(11, 5), noise(10, 7), noise(10, 4)], 2) * 0.04
    im[nacre] *= ratio[nacre]
    save()

    canvas("pearl", 2, (238, 241, 244))
    # Irregular pearloid chips. Leave a few broad milky facets unbroken
    # alongside tight ripples and thin bright shell edges.
    for _ in range(5900):
        x, y = rng.uniform(300, 1050), rng.uniform(240, 790)
        cover = np.array([237, 238, 240]) + rng.normal(0, 2, 3) + rng.normal(0, 13)
        r = rng.uniform(2, 18)
        a = rng.uniform(-pi, pi)
        p = np.arange(5) * 1.256 + a
        pts = np.c_[np.cos(p), np.sin(p)] * rng.uniform(0.3, 1, (5, 1)) * r + [x, y]
        cv2.fillPoly(im, [xy(pts)], tuple(cover))
        cv2.fillPoly(im, [xy(pts[:3])], tuple(cover + rng.uniform(-11, 27)))
        cv2.polylines(im, [xy(pts[1:4])], False, tuple(cover + rng.uniform(10, 26)), thick(0.8))
    im += (noise(20, 10) * 3 + noise(1, 2) * 1.5)[:, :, None]
    for x, y in screws + pots:
        cv2.circle(im, xy([(x, y)])[0], thick(8 if (x, y) in screws else 33), (157, 157, 155), -1)
    save()

    canvas("serial", 3, (239, 243, 245))
    ink = (28, 29, 31)
    draw_curve(
        ink,
        0,
        (2214, 413),
        (2232, 455, 2206, 495, 2186, 518),
        (2224, 506, 2250, 499, 2285, 495),
        (2263, 490, 2233, 501, 2207, 506),
        (2224, 473, 2226, 442, 2214, 413),
    )
    draw_curve(ink, 0, (2368, 484), (2423, 481, 2484, 501, 2504, 529), (2478, 519, 2463, 491, 2368, 484))
    words("Ibanez", "arialbi", (2288, 475), (159, 31), -18, (169, 125, 48))
    words("Premium", "BRUSHSCI", (2317, 465), (99, 16), -18, ink)
    words("JEM", "BRUSHSCI", (2402, 507), (38, 16), -5, ink)
    save()
    canvas("dials", 4, (243, 245, 242))
    for name, (x, y) in zip(["VOLUME", "TONE"], pots):
        words(name, "ARIALBD", (x, y), (34, 7), 196, (97, 79, 52))
        for k in range(1, 11):
            a = (184 + k * 29) * pi / 180
            words(
                str(k),
                "ARIALBD",
                (x + 25 * cos(a), y + 25 * sin(a)),
                (5 if k < 10 else 9, 7),
                90 - a * 180 / pi,
                (116, 89, 46),
            )
    save()

    canvas("shade", 1.5, (239, 242, 244))
    uv = np.array([2025.6 - body[:, 0] * 2.45035, 432 + body[:, 1] * 2.445]).T
    outline_mask = np.zeros(im.shape[:2], np.uint8)
    cv2.fillPoly(outline_mask, [xy(uv)], 255)
    ao = cv2.distanceTransform(outline_mask, cv2.DIST_L2, 3)
    im -= (np.exp(-ao / 8) * 16)[:, :, None]
    # Contact shadow below the bridge equipment and individual scalloped
    # channels of the Lion's Claw route.
    bridge = np.zeros(im.shape[:2], np.float32)
    cv2.rectangle(bridge, xy([(313, 340)])[0], xy([(482, 524)])[0], 102, -1)
    im -= cv2.GaussianBlur(bridge, (0, 0), 22)[:, :, None]
    for i in range(6):
        u, v = 272, 366 + i * 26.4
        channel = np.zeros_like(bridge)
        cv2.line(channel, xy([(u, v)])[0], xy([(322, v)])[0], 37, thick(18))
        im -= cv2.GaussianBlur(channel, (0, 0), 6.2)[:, :, None]
    for poly, amt, radius in [(guard, 64, 6), (grip, 20, 6)]:
        uv = np.array([2025.6 - poly[:, 0] * 2.45035, 432 + poly[:, 1] * 2.445]).T
        mask = np.zeros(im.shape[:2], np.float32)
        cv2.fillPoly(mask, [xy(uv)], amt)
        im -= cv2.GaussianBlur(mask, (0, 0), radius)[:, :, None]
    save()


if __name__ == "__main__":
    default = "C:/Program Files/Blender Foundation/Blender 5.2/blender.exe" if os.name == "nt" else "blender"
    with TemporaryDirectory() as tmp:
        work = Path(tmp)
        triangulate(work)
        textures(work)
        subprocess.run(
            [
                os.getenv("BLENDER", default),
                "-b",
                "--factory-startup",
                "--python-exit-code",
                "1",
                "--python",
                str(Path(__file__).with_name("jem_build.py")),
                "--",
                tmp,
                "jem",
            ],
            check=True,
        )
