"""Generate procedural surface maps and curved-top triangulations for Blender."""

from pathlib import Path
from math import pi, cos, sin
from tempfile import TemporaryDirectory
import os
import subprocess
import sys

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont
from scipy.spatial import Delaunay

import shapes as s


class Finish:
    """Texture with coordinates in mm, using band-limited noise for worn lacquer and grain."""

    def __init__(self, part, density):
        self.part = part
        x0, x1, y0, y1 = s.RECT[part]
        self.p = density
        self.w, self.h = round((x1 - x0) * density), round((y1 - y0) * density)
        self.x = np.linspace(x0, x1, self.w, dtype=np.float32)[None, :]
        self.y = np.linspace(y1, y0, self.h, dtype=np.float32)[:, None]
        self.origin = x0, y1

    def xy(self, pts):
        return ((np.asarray(pts) - self.origin) * [self.p, -self.p]).round().astype(np.int32)

    def noise(self, sx, sy=None):
        a = rng.standard_normal(
            (max(2, round(self.h / self.p / (sy or sx))), max(2, round(self.w / self.p / sx))),
            dtype=np.float32,
        )
        return cv2.resize(a, (self.w, self.h), interpolation=cv2.INTER_CUBIC)

    def color(self, base, value):
        self.rgb = np.array(base, dtype=np.float32) + value[:, :, None]

    def layer(self, value, color):
        a = np.clip(value, 0, 1)[:, :, None]
        self.rgb += a * (color - self.rgb)

    def mask(self, contour):
        return cv2.fillPoly(np.zeros((self.h, self.w), np.float32), [self.xy(contour)], 1.0)

    def edge(self, contour):
        return cv2.distanceTransform(self.mask(contour).astype("uint8"), cv2.DIST_L2, 5) / self.p

    def shadow(self, contour, strength=0.68, width=2.3):
        mask = self.mask(contour + [1.1, -1.1])
        self.rgb *= (1 - strength * cv2.GaussianBlur(mask, (0, 0), self.p * width))[:, :, None]

    def patina(self, contour, ash=None):
        d = self.edge(contour)
        n = self.noise(0.26) + 1.1 * self.noise(1.1) + 1.2 * self.noise(3.7)
        age = n + self.noise(9) * 1.4 - 1.15 * d - 2
        if self.part == "body":
            # Localized abrasion at the waist, forearm rest and cable side.
            for x, y, w, h, depth in [(762, -143, 68, 45, 37), (539, -113, 36, 31, 18),
                                      (782, 119, 52, 38, 19), (804, 16, 24, 50, 7),
                                      (796,-95,23,16,19), (728,-151, 33,15,10), (510,-128,28,20,12)]:
                age += depth * (.26 if lp else 1) * np.exp(-(((self.x-x)/w)**2 + ((self.y-y)/h)**2))
            age += (1 if lp else 2.4) * self.noise(8, 4)
        if self.part != "guard":
            wood = self.noise(8, .35) * 12 + self.noise(.3) * 9 + self.noise(6, 2.1) * 8
            wood += self.noise(17, 9) * 15 - 15*np.maximum(self.noise(4,.45), 0)**2
            if ash is not None:
                # Removing the tinted finish exposes the same growth rings.
                wood = wood * .34 + ash
            # The forearm polishes the wood gradually. At the waist and around
            # hardware, the lacquer chips away with a much crisper dark edge.
            rub = np.clip((self.x - 621) / 77, 0, 1) * np.clip((-self.y-36)/53, 0, 1)
            if self.part == "body":
                age = age * (1-rub) + cv2.GaussianBlur(age, (0,0), 4.2) * rub
            else:
                rub = 0
            self.layer((age + 3.2) * .097, [129, 79, 30] if not lp else [115, 76, 36])
            edge = np.clip(.45 + .33*n, .1, .96) if self.part == "body" else 1
            self.layer((age + .5) * .78 * (1-.95*rub) * edge, [73, 48, 22])
            self.layer((age - .7) * (.9-.79*rub), np.array([170, 133, 91]) + wood[:, :, None])
            self.layer((age - 3) * (.25-.16*rub), np.array([185, 160, 124]) + wood[:, :, None])
        # Fine lacquer checking, a few longer scratches and tiny edge chips.
        imperfections = np.zeros((self.h, self.w), np.float32)
        for i in range(550 if self.part == "body" else 95):
            x = rng.integers(0, self.w)
            y = rng.integers(0, self.h)
            angle = rng.normal(1.6, 0.45) if i % 4 else rng.uniform(-pi, pi)
            depth = rng.uniform(.03, .24) * (.48 if self.part != 'body' else 1)
            if i % 5 == 0 and self.part == 'body' and not lp:
                cv2.line(imperfections, (x, y), (x+rng.integers(-9, 10), y+rng.integers(-9, 10)),
                         rng.uniform(.36, .88), 2)
            for _ in range(int(rng.exponential(4) + 1)):
                u, v = 3 * self.p * rng.random() * np.array([cos(angle), sin(angle)])
                xx, yy = round(x + u), round(y + v)
                cv2.line(imperfections, (x, y), (xx, yy), depth)
                x, y = xx, yy
                angle += rng.normal(0, 0.18)
        # Fine nitrocellulose checking is predominantly across the grain.
        if self.part == "body":
            for i in range(390 if lp else 110):
                x = rng.uniform(0, self.w)
                y = rng.integers(-self.h // 2, self.h)
                depth = rng.uniform(.015, .078) if lp else rng.uniform(.045, .17)
                slope = rng.normal(0, .42)
                for j in range(rng.integers(5, 150)):
                    xx = x + rng.normal(slope, .92)
                    cv2.line(imperfections, (round(x), y), (round(xx), y + 6), depth)
                    x, y = xx, y+6
        self.layer(np.roll(imperfections, 1, 1) * 0.52, [255, 236, 211])
        self.layer(imperfections, [35, 13, 6])
        return age

    def veins(self):
        warp = self.noise(36, 14) * 0.9 + self.noise(10, 5) * 0.13
        ph = self.y + warp
        lines = np.cos(ph * 3 + np.sin(ph * 0.63) * 1.2)
        return 8 * self.noise(56, 3) + 6 * self.noise(9, 0.25) - 9 * np.maximum(lines, 0) ** 6

    def text(self, word, font, pos, size, angle, color):
        path = Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts" / (font + ".ttf")
        if not path.is_file():
            path = "DejaVuSans.ttf"
        f = ImageFont.truetype(str(path), 160)
        img = Image.new("L", (2400, 300))
        ImageDraw.Draw(img).text((70, 12), word, fill=255, font=f)
        img = img.crop(img.getbbox()).resize(
            tuple(round(k * self.p) for k in size), Image.Resampling.LANCZOS
        )
        img = img.rotate(angle, resample=Image.Resampling.BICUBIC, expand=True)
        out = Image.new("L", (self.w, self.h))
        x, y = self.xy(pos)
        out.paste(img, (x - img.width // 2, y - img.height // 2))
        self.layer(np.array(out, dtype=np.float32) / 255, color)

    def save(self, surface=None, contour=None, quality=83):
        # Avoid encoding procedural grain on the unused space around irregular UV islands.
        if contour is not None:
            used = cv2.dilate(self.mask(contour), np.ones((23, 23), np.uint8))
            self.rgb[used == 0] = np.mean(self.rgb[used > 0], axis=0)

        def jpg(pixels, name, q):
            cv2.imwrite(
                str(tmpdir / f"{name}.jpg"),
                np.clip(pixels, 0, 255).astype("uint8")[:, :, ::-1],
                [cv2.IMWRITE_JPEG_QUALITY, q, cv2.IMWRITE_JPEG_OPTIMIZE, 1],
            )

        jpg(self.rgb, self.part, quality)
        if surface:
            roughness, metal = surface
            orm = np.stack([np.ones_like(metal), roughness, metal], 2) * 255
            if contour is not None:
                orm[used == 0] = [255, 96, 0]
            jpg(
                cv2.resize(orm, None, fx=0.5, fy=0.5, interpolation=cv2.INTER_AREA),
                self.part + "-orm",
                72,
            )


# Relative contact intensity, string 1 (high E) to 6 (low E). This is a
# player's wear pattern, independent of the song currently on the screen.
# Open C / G / D / Am / E grips, A-minor pentatonic box, then E-minor leads.
CONTACT = {
    1:  (.24, 1.0, .71,  0,    0,   .15),
    2:  (.68, .21, .94, 1.0, .85,    0),
    3:  (.67, .91,  0,   .1, .83,   .69),
    5:  (.81, .92, .83, .50, .28,   .35),
    7:  ( 0,   .1, 1.0, .77, .42,    0),
    8:  (.59, .85,  0,   0,   0,     0),
    12: (.86, .98, .52, .2,   0,     0),
    14: ( 0,   0,  .92, .3,   0,     0),
    15: (.43, .82,  0,   0,   0,     0),
}
# Extra displacement toward the bass strings when bending, in millimetres.
BEND_WEAR = {(7, 3): 6, (8, 2): 4, (14, 3): 7.5, (15, 2): 6, (15, 1): 3}


def contact_pattern(a):
    pressure = np.zeros((a.h, a.w), np.float32)
    for fret, weights in CONTACT.items():
        lo, hi = s.fret(L, fret-1), s.fret(L, fret)
        span = hi - lo
        for string, weight in enumerate(weights, 1):
            if not weight:
                continue
            # Press behind the crown. Finger pads stay roughly the same width
            # even though fret spacing decreases as we approach the body.
            cx = hi - min(8.4, span * .44) + rng.normal(0, .68)
            cy = (35 + cx / L * 17) * (.5 - (string - 1) / 5)
            depth = BEND_WEAR.get((fret, string), 0)
            along = np.clip((cy - a.y) / max(depth, .01), 0, 1)
            u = (a.x - cx + (cy - a.y)*.23) / min(6.3, span * .36)
            v = (a.y - cy + along*depth) / (2.2 + 1.7*weight)
            pressure += weight * np.exp(-(u*u + v*v)) * (1 - .43*along if depth else 1)
    return np.minimum(1, pressure)


def board():
    a = Finish("board", 9)
    x, y = a.x, a.y
    width = s.board_width(x, L)
    rng_state = a.noise(31, 1.4)
    pores = np.maximum(a.noise(2.7, 0.16) - 0.75, 0)
    a.color(
        [79, 42, 32] if lp else [227, 165, 83],
        a.veins() * (.84 if lp else .48) + 5 * rng_state + 5 * a.noise(0.14) - (28 if lp else 9) * pores,
    )
    roughness = (.52 if lp else .32) + .05 * rng_state
    # Each trapezoid cuts through different folded layers of pearloid.
    # Boundaries between layers catch a thinner highlight than their faces.
    folds = a.noise(10, 8) + a.noise(3, 4)*.47
    flakes = a.noise(.2)*4 + a.noise(2, 3)*11 + a.noise(4, 7)*10
    folds += .34 * np.sin(flakes * .14 + x*.82 - y*1.14)
    fleck = np.tanh(3.6 * folds)
    nacre = flakes + 22*fleck + 23*np.exp(-100 * (folds - .08)**2)
    pearl = np.array([217, 215, 202]) + nacre[:, :, None]
    pearl += np.stack([fleck * 6, -2 * fleck, -10 * fleck], 2)
    a.layer((np.abs(y) - width / 2 + 3) / 5, [48, 25, 12])
    scratches = a.noise(.33, 2.4)
    contact = contact_pattern(a)
    wear = np.clip(contact * (1 + .06*scratches + .13*rng_state + .10*a.noise(.47)), 0, 1)
    # Rosewood burnishes with contact. Amber maple lacquer first dulls
    # and then reveals gray bare wood only at the most heavily used stops.
    if lp:
        a.layer(wear * .76, np.array([153, 93, 60]) + (8*rng_state)[:, :, None])
        roughness -= .24 * wear
    else:
        # A thin amber rim around the break in the lacquer, then a pale,
        # desaturated core where the pad has rubbed the raw maple smooth.
        a.layer(wear * .72, [182, 111, 50])
        # Lower chord grips repeatedly polish the grain. Bends leave thinner,
        # directional scratches in the finish, with less exposed end grain.
        lead = np.clip((x - s.fret(L, 5)) / 42, 0, 1)
        bare = np.clip((wear - .43 - .15 * lead - .048 * rng_state) * 5, 0, 1)
        grain = scratches*6 + rng_state*11 + a.noise(.24)*6
        a.layer(bare, np.array([160, 122, 78]) + grain[:, :, None])
        polish = np.clip((contact - .52) * 1.7, 0, .66) * (1 - .52 * lead)
        a.layer(polish, np.array([225, 194, 151]) + grain[:, :, None])
        roughness += .14 * wear + .16 * bare - .42 * polish
    a.rgb -= pores[:, :, None] * wear[:, :, None] * (29 if lp else 14)
    for i in range(1, 23):
        lo, hi = s.fret(L, i - 1), s.fret(L, i)
        mid = (lo + hi) / 2
        ys = 35 + mid / L * 17
        # Tight contact shadows under the fret crowns, with dust and mild verdigris.
        d = (x - hi) + a.noise(0.4) * 0.12
        a.layer(np.exp(-d*d/3.3) * (.49 + .11*scratches + .17*contact), [21,16,11])
        if i not in (3, 5, 7, 9, 12, 15, 17, 19, 21):
            continue
        if lp:
            u = min(8.2, (hi - lo) * .31)
            v = 14.1 + .32 * i
            # The long edge faces the nut, sides flare slightly like a keystone.
            brim = s.outline((mid-u, -v), (mid-u, v),
                             (mid, v-1.9, mid+u*.62, v-3.1, mid+u, v-3.2),
                             (mid+u, -v+3.2), (mid+u*.62, -v+3.1, mid, -v+1.9, mid-u, -v))
            a.layer(a.mask(s.inset(brim, -.25)), [30, 17, 12])
            mask = a.mask(brim)
            a.layer(mask, pearl)
            roughness[mask > 0] = .23 + fleck[mask > 0] * .076
        else:
            for center in [-ys * 0.296, ys * 0.296] if i == 12 else [0]:
                r = np.hypot(x - mid, y - center)
                a.layer((3.45 - r) * 6, [86, 57, 29])
                a.layer((3.15 - r) * 6, np.array([30, 23, 18]) + a.noise(0.15)[:, :, None] * 3)
    a.save((np.clip(roughness,.18,.82), np.zeros_like(roughness)), quality=93)


def top():
    a = Finish("body", 4)
    c = s.LP if lp else s.TELE
    inset = s.inset(c, 1.45 if lp else 4.8)
    # Regular sample grid plus the exact perimeter make a continuous carved maple top.
    xy = np.stack(np.meshgrid(np.arange(377, 840, 4), np.arange(-173, 174, 4)), 2).reshape(-1, 2)
    margin = a.edge(inset)
    p = a.xy(xy)
    pts = np.vstack([inset, xy[margin[p[:, 1], p[:, 0]] > 1.6]]) if lp else inset
    f = Delaunay(pts).simplices
    centroids = pts[f].mean(1)
    inside = [cv2.pointPolygonTest(inset.astype("float32"), q, False) >= 0 for q in centroids]
    px = a.xy(pts)
    d = margin[px[:, 1], px[:, 0]]
    d[: len(inset)] = 0.0
    # The top dips just inside the binding, then rises to the pickup plane.
    t = np.clip((d - 3) / 78.0, 0, 1)
    recurve = .28 * np.exp(-((d - 12) / 11)**2) * np.minimum(1, d / 9)
    z = -11.5 + 8.0 * (3 * t**2 - 2 * t**3) - recurve if lp else np.full(len(pts), -6.0)
    np.savez(tmpdir / "cap.npz", xyz=np.c_[pts, z], faces=f[inside])
    flecks = a.noise(0.28)
    ash = None
    if lp:
        a.color([212, 153, 67], a.noise(61) * 2.2 + a.noise(6) * 1.3 + flecks * 10)
        a.layer(np.exp(-margin / 12) * 0.15, [146, 90, 21])
        a.layer(np.maximum(0, (a.x - 608)/590), [104, 65, 25])
    else:
        # Curving growth rings and intermittent open pores of ash under amber lacquer.
        grain = a.y + a.noise(125, 46)*10 + a.noise(46, 16)*.84
        grain += 2.2*np.sin(a.x/55 + .065*grain)
        pores = np.maximum(np.sin(grain * .76 + .95*np.sin(grain*.84)), 0)**11
        growth = a.noise(148, 29) * 7 + np.sin(grain*.29)*5
        ash = growth * 1.15 - pores * 27 + flecks * 6
        a.color([226, 168, 77], flecks * 6 + growth)
        a.layer(pores * (.16 + .12*a.noise(25, .32)), [87, 44, 10])
        a.layer(np.maximum(a.noise(13,.32)-1,0)*.13, [111, 60, 20])
        a.layer(np.exp(-margin / 18) * .38, [182, 102, 23])
    age = a.patina(c, ash)
    a.shadow(s.LP_GUARD if lp else s.TELE_GUARD, 0.88, 3 if lp else 1.4)
    a.shadow(s.rounded(418, 0, 104, 59, 6))
    if lp:
        for x in s.LP_PICKUPS:
            a.shadow(s.rounded(x, 0, 48, 93, 5), 0.92)
        for x in [628, s.LP_TAIL]:
            a.shadow(s.rounded(x, 0, 20, 90, 9))
        for x, y in s.LP_KNOBS + [s.LP_SWITCH]:
            a.shadow(s.rounded(x, y, 29, 29, 14))
    else:
        a.shadow(s.rounded(s.TELE_BRIDGE, 0, 92, 80, 6))
        a.shadow(s.rounded(*s.TELE_CONTROL, 170, 33, 16))
    metal = np.clip(0.25 - age, 0, 1) * 0.72 if lp else np.zeros_like(age)
    a.save((.30 + .036 * flecks + .3 * np.clip(.24 * age, 0, 1), metal), contour=c, quality=90)


def script_mark(a):
    """Fine joined strokes in the face veneer. Axes follow each tilted peghead."""
    # The letterforms lie across the LP crown and along the Tele tuner line.
    if lp:
        curves = [
            (4.7, (22,17),(23,8,24,4,16,7),(8,9,9,10,7,21),
             (4,44,-1,56,18,39),(20,25),(15,65)),
            (4.6, (20,39),(24,32,27,47,32,20),(29,38),(32,45,38,33,40,32)),
            (6.3, (35,6),(35.5,6)),
            (4.6, (46,4),(41,36),(40,43,55,37,54,22),(54,17,53,16,50,18)),
            (4.1, (53,35),(62,29),(65,9,70,28,70,31),(67,41,51,26,68,17),
             (73,14,76,20,83,14)),
            (4.5, (82,14),(79,12,76,32,83,30),(93,29,93,10,90,12),
             (87,24,94,25,99,19)),
            (4.6, (102,8),(99,24),(104,8,114,1,112,12),(106,42),(105,48,111,47,112,42)),
        ]
        origin, angle, size = (-137,0), 90, .323
    else:
        curves = [
            (3., (3,19),(17,3,52,-4,47,4),(42,10,21,21,13,33)),
            (2.7, (21,16),(37,16),(59,16,43,10,38,18),(32,30,52,25,59,13)),
            (2.9, (54,24),(67,8,70,12,61,22),(57,28,68,24,74,18)),
            (2.7, (77,14),(71,13,65,25,72,24),(78,23,90,5,98,2),
             (95,0,67,27,81,24),(97,21,99,12,93,14),(84,16,80,29,96,23)),
            (2.7, (96,23),(104,15),(105,10,97,17,111,14),(105,24),(111,23)),
        ]
        origin, angle, size = (-58,10), 168, .407
    mask = np.zeros_like(a.rgb[:,:,0], dtype=np.uint8)
    angle *= pi / 180
    for width, start, *spans in curves:
        path = [np.array(start)]
        for span in spans:
            if len(span) == 2:
                path.append(np.array(span))
            else:
                b, c, d = np.reshape(span,(3,2))
                p = path[-1]
                for t in np.linspace(.05,1,20):
                    path.append(p*(1-t)**3 + b*3*t*(1-t)**2 + c*3*t*t*(1-t) + d*t**3)
        xy = (np.array(path) - [57, 30 if lp else 16]) * [size, -size]
        pts = a.xy(xy @ [[cos(angle),sin(angle)],[-sin(angle),cos(angle)]] + origin)
        cv2.polylines(mask, [pts], False, 255, max(1,round(a.p*size*width)), cv2.LINE_AA)
    if not lp:
        edge = cv2.dilate(mask, np.ones((9,9),np.uint8))
        a.layer(edge / 255, [29,19,13])
    ink = [224,209,162] if lp else [163,127,63]
    a.layer(mask / 255, np.array(ink) + 23*a.noise(1.8,.7)[:,:,None])


def head():
    a = Finish("head", 10)
    if lp:
        a.color([13, 11, 10], a.noise(5) * 1.5 + a.noise(0.2) * 2)
        a.patina(s.LP_HEAD)
        a.text("Les Paul", "FRSCRIPT", (-97, 0), (49, 13), 177, [123, 92, 58])
        a.text("M O D E L", "arialbd", (-111, 9), (13, 2.35), 177, [159, 119, 70])
    else:
        a.color([218, 151, 68], a.veins() * .58 + a.noise(0.2) * 4)
        a.patina(s.TELE_HEAD)
        a.shadow(s.rounded(-90, 14, 10, 10, 4.9), .52, 1.8)
        a.text("TELECASTER", "ARIALNB", (-79, 24), (24, 3.4), 168, [39, 26, 15])
    script_mark(a)
    for x, y in s.LP_PEGS if lp else s.TELE_PEGS:
        a.shadow(s.rounded(x, y, 12.5, 12.5, 6), .36, .95)
    a.save((.28 + .006*a.noise(3), np.zeros_like(a.rgb[:,:,0])),
           contour=s.LP_HEAD if lp else s.TELE_HEAD, quality=94)


def decals():
    a = Finish("decals", 6)
    if not lp:
        a.color([199, 200, 194], a.noise(.16, 3)*5 + a.noise(1.4)*4)
        for i, word in enumerate(("F E N D E R", "PAT. PEND.", "  5 1 7 2  ")):
            x, y = 616 + 5.6*i, -7 - i*1.6
            a.text(word, "arialbd", (x+.35,y+.24), (23, 3.4), 74, [243,240,232])
            a.text(word, "arialbd", (x,y), (23, 3.4), 74, [100,99,94])
        a.save(contour=s.rounded(s.TELE_BRIDGE, 0, 98, 86, 6), quality=93)
        return
    a.color([235, 207, 158], np.zeros((a.h, a.w), np.float32))
    sx, sy = s.LP_SWITCH
    for word, sign in [("RHYTHM", 1), ("TREBLE", -1)]:
        for i, char in enumerate(word):
            ang = (i - 2.5) * 0.214
            a.text(
                char,
                "arialbd",
                (sx - sign * 12.7 * cos(ang), sy + 12.7 * sin(ang)),
                (2.1, 3.35),
                90 - sign * ang * 180 / pi,
                [111, 65, 28],
            )
    for (x, y), rotation in zip(s.LP_KNOBS, [1.62, .81, 2.58, -.25]):
        d = np.hypot(a.x - x, a.y - y)
        glow = np.exp(-(((d - 11) / 2.8) ** 2))
        theta = np.arctan2(a.y-y, a.x-x)
        rays = np.sin(64 * theta + rotation)
        sheen = np.maximum(0, np.cos(theta + rotation)) ** 3
        a.layer(18 - d, np.array([125, 61, 12]) + glow[:, :, None] * [63, 41, 8] +
                rays[:,:,None] * 13 + sheen[:,:,None] * [90, 79, 53])
        for i in range(11):
            ang = rotation + (i - 2) * 2 * pi / 13
            a.text(
                str(i),
                "arialbd",
                (x + 12 * cos(ang), y + 12 * sin(ang)),
                (3 if i == 10 else 1.85, 2.7),
                90 + ang * 180 / pi,
                [255, 232, 191],
            )
    a.save(quality=89)


def hardware():
    a = Finish("guard", 4)
    a.color([250, 232, 190] if lp else [15, 13, 13], a.noise(13) * 2 + a.noise(0.3) * 2)
    a.patina(s.LP_GUARD if lp else s.TELE_GUARD)
    if not lp:
        a.shadow(s.rounded(s.TELE_NECK, 0, 16, 71, 8))
        a.layer(np.exp(-a.edge(s.TELE_GUARD)/.64)*.38,[132, 112, 81])
    # Pick scuffs on the treble side: a fan of hairlines about the player's wrist.
    scratches = np.zeros((a.h, a.w), np.float32)
    for i in range(610):
        x, y = rng.normal(536, 31), rng.uniform(18, 74)
        end = x + rng.uniform(-5,2), y + rng.uniform(1, 14)
        p, q = a.xy([(x,y), end])
        cv2.line(scratches, p, q, rng.uniform(.02,.14))
    a.layer(scratches, [96, 77, 52] if lp else [142, 138, 134])
    for x, y in s.LP_SCREWS if lp else s.TELE_SCREWS:
        a.shadow(s.rounded(x, y, 7, 7, 3), 0.64, 1)
    a.save(contour=s.LP_GUARD if lp else s.TELE_GUARD)
    a = Finish("metal", 7)
    scratch = a.noise(0.12, 3)
    dirt = a.noise(5) + 0.8 * a.noise(0.2) + 0.8 * a.noise(0.5) + 0.4 * scratch
    a.color([210, 209, 203], -6 * dirt + 3 * scratch)
    a.layer((dirt - 2.25) * 0.23, [100, 68, 41])
    old = np.clip(dirt - 1.7, 0, 1)
    a.save((0.205 + 0.05 * dirt + 0.14 * old, 0.91 - 0.33 * old))


if __name__ == "__main__":
    default = (
        "C:/Program Files/Blender Foundation/Blender 5.2/blender.exe" if os.name == "nt" else "blender"
    )
    blender = os.getenv("BLENDER", default)
    here = Path(__file__).resolve().parent
    for model in sys.argv[1:] or ["lp", "tele"]:
        if model not in ("lp", "tele"):
            sys.exit("Usage: python scripts/guitar-models/surfaces.py [lp] [tele]")
        lp = model == "lp"
        L = 628 if lp else 648
        rng = np.random.default_rng(1958 if lp else 1952)
        with TemporaryDirectory() as work:
            tmpdir = Path(work)
            for func in [board, top, head, hardware]:
                func()
            decals()
            subprocess.run(
                [
                    blender,
                    "-b",
                    "--factory-startup",
                    "--python-exit-code",
                    "1",
                    "--python",
                    str(here / "build.py"),
                    "--",
                    work,
                    model,
                ],
                check=True,
            )
