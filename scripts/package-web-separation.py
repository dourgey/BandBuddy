"""Package BandBuddy's website and its standalone web tools."""
import argparse
from functools import cache
import gzip
import hashlib
import io
import json
import posixpath
import re
import struct
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

ROOT = Path(__file__).resolve().parents[1]
SITE = ROOT / "site"
WEIGHT = "separate/models/perceptual-fp16.safetensors"
SHA256 = "c0ac06e4a16ce7e765ea6622b7d58bfa58957a03cab0fc42b15387a399c6c177"
ASSETS = (
    "app.js", "audio.js", "demo.mp3", "dsp.js", "fft.js", "index.html",
    "kernels.js", "model.js", "network.js", "offline.js", "player.js",
    "style.css", "license.txt", "worker.js",
)
GUITAR_ASSETS = (
    "app.js", "backing.js", "demo.js", "guitar3d.js", "legacy-gtp.js", "music.js",
    "player.js", "reader.js", "score.js", "style.css", "views.js",
    "drums3d.js", "drum-score.js", "models/prs.glb", "models/jem.glb", "models/bass.glb", "models/tama.glb",
    "models/lp.glb", "models/tele.glb", "vendor/alphaTab.js", "vendor/icons.js",
    "vendor/sonivox.sf2", "vendor/three.js", "vendor/Apache-2.0.txt",
    "vendor/alphatab-LICENSE.txt", "vendor/lucide-LICENSE.txt",
    "vendor/sonivox-LICENSE.txt", "vendor/three-LICENSE.txt",
)
TOOLBOX_ASSETS = (
    "appearance.css", "theme.js", "assets/crossed-instruments.webp",
    "toolbox/common.css", "toolbox/home.css", "toolbox/instruments.webp",
    "metronome/app.js", "metronome/pulse.js", "metronome/style.css",
)
WEBSITE_ASSETS = (
    "index.html", "wiki.html", "privacy.html", "main.js", "home.js", "wiki.js", "privacy.js",
    "stage.js", "assets/guitar-points.js",
    "styles.css", "home.css", "wiki.css", "robots.txt", "sitemap.xml",
    "assets/arsenal.webp", "assets/community-qr.webp", "assets/demo-bass.mp3",
    "assets/demo-drums.mp3", "assets/demo-guitar.mp3", "assets/icon.png", "assets/library.webp",
    "assets/practice-room.png", "assets/practice-room.webp", "assets/stage.webp", "assets/woodshed.webp",
    "tool/index.html", "tool/retire-separator-worker.js", "visualize/index.html", "metronome/index.html",
)
INDEX = """<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="icon" href="data:,">
<meta http-equiv="refresh" content="0; url=./separate/"><title>BandBuddy</title>
<a href="./separate/">打开音轨分离</a></html>"""


def instructions(bundled):
    port = 8768 if bundled else 8767
    return f"""BandBuddy 网页分离

解压后，在此目录打开终端并运行

python -m http.server {port} --bind 127.0.0.1

用 Chrome 或 Edge 打开 http://127.0.0.1:{port}/separate/
操作说明见页面右上角的「使用帮助」。
"""


# Static pages, CSS URLs and ES modules use quoted relative asset paths.
# The separator maintains its own versioned offline cache and stays byte-exact.
ASSET_URL = re.compile(r"""(["'])([\w./-]+\.(?:css|js|webp|png|mp3|glb|sf2))\1""")


def web_instrument(data):
    """Repack the Blender GLBs for the web, preserving the source files."""
    from PIL import Image

    magic, version, size, length, kind = struct.unpack_from("<4sIII4s", data)
    if (magic, version, size, kind) != (b"glTF", 2, len(data), b"JSON"):
        raise ValueError("Expected a glTF 2 binary with an embedded JSON chunk")
    doc = json.loads(data[20:20 + length])
    source = memoryview(data)[28 + length:]
    if len(doc["buffers"]) != 1 or struct.unpack_from("<I4s", data, 20 + length) != (len(source), b"BIN\0"):
        raise ValueError("Expected a single embedded GLB buffer")
    images = {image["bufferView"]: image for image in doc["images"]}
    packed = bytearray()
    for index, view in enumerate(doc["bufferViews"]):
        offset = view.get("byteOffset", 0)
        chunk = source[offset:offset + view["byteLength"]]
        if index in images and images[index]["mimeType"] == "image/jpeg":
            with Image.open(io.BytesIO(chunk)) as texture:
                # Keep extra resolution for the close-up fretboard and inlays.
                limit = 2304 if images[index].get("name") in {"board", "birds", "vine"} else 1024
                texture.thumbnail((limit, limit), Image.Resampling.LANCZOS)
                encoded = io.BytesIO()
                texture.save(encoded, "JPEG", quality=74, optimize=True)
                if encoded.tell() < len(chunk):
                    chunk = encoded.getvalue()
        view.update(byteOffset=len(packed), byteLength=len(chunk))
        packed.extend(chunk)
        packed.extend(b"\0" * (-len(packed) % 4))
    doc["buffers"][0]["byteLength"] = len(packed)
    header = json.dumps(doc, separators=(",", ":")).encode()
    header += b" " * (-len(header) % 4)
    return (struct.pack("<4sIII4s", b"glTF", 2, 28 + len(header) + len(packed), len(header), b"JSON")
            + header + struct.pack("<I4s", len(packed), b"BIN\0") + packed)


def public_asset(path):
    data = (SITE / path).read_bytes()
    return web_instrument(data) if path.endswith(".glb") else data


def website_files():
    paths = (*WEBSITE_ASSETS, *TOOLBOX_ASSETS, *("guitar/" + name for name in GUITAR_ASSETS))

    @cache
    def render(path):
        data = public_asset(path)
        if not path.endswith((".html", ".css", ".js")) or path.startswith("guitar/vendor/"):
            return data

        def version(match):
            quote, url = match.groups()
            target = posixpath.normpath(posixpath.join(posixpath.dirname(path), url))
            if target not in paths:
                raise ValueError(f"{path} references an unpackaged asset: {url}")
            # Hash rendered dependencies so changing an image also updates its CSS URL.
            digest = hashlib.sha256(render(target)).hexdigest()[:16]
            return f"{quote}{url}?v={digest}{quote}"

        return ASSET_URL.sub(version, data.decode("utf-8")).encode("utf-8")

    for path in paths:
        data = render(path)
        yield path, data
        # Keep the originals for clients without gzip support.
        if path.startswith("guitar/") and (path.endswith(".glb") or len(data) >= 512 * 1024):
            yield path + ".gz", gzip.compress(data, compresslevel=6, mtime=0)


def package_website():
    output = ROOT / "output" / "BandBuddy-Website.zip"
    output.parent.mkdir(exist_ok=True)
    with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:
        for path, data in website_files():
            archive.writestr(path, data, compress_type=ZIP_STORED if path.endswith(".gz") else ZIP_DEFLATED)
        for name in ASSETS:
            archive.write(SITE / "separate" / name, "separate/" + name)
        archive.write(ROOT / "LICENSE", "LICENSE")
    print(output, output.stat().st_size, "bytes")


def package(bundled, toolbox=False):
    if bundled:
        with (SITE / WEIGHT).open("rb") as file:
            if hashlib.file_digest(file, "sha256").hexdigest() != SHA256:
                raise ValueError("Invalid model. Run node scripts/prepare-web-separation.mjs first.")
    name = "BandBuddy-Web-Offline.zip" if bundled else "BandBuddy-Web.zip"
    if toolbox:
        name = "BandBuddy-Toolbox.zip"
    output = ROOT / "output" / name
    output.parent.mkdir(exist_ok=True)
    with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:
        if toolbox:
            page = (SITE / "tool/index.html").read_text(encoding="utf-8")
            page = page.replace('href="../visualize"', 'href="../guitar/"')
            page = page.replace('href="../"', 'href="https://bandbuddy.cn/" data-theme-link')
            archive.writestr("index.html", page)
            for path in TOOLBOX_ASSETS:
                archive.write(SITE / path, path)
            for source, path in (
                ("metronome/index.html", "metronome/index.html"),
                ("visualize/index.html", "guitar/index.html"),
            ):
                page = (SITE / source).read_text(encoding="utf-8")
                archive.writestr(path, page.replace('href="../tool"', 'href="../"'))
            for name in GUITAR_ASSETS:
                path = "guitar/" + name
                archive.writestr(path, public_asset(path))
        else:
            archive.writestr("index.html", INDEX)
            archive.writestr("使用说明.txt", instructions(bundled).encode("utf-8-sig"))
            archive.write(SITE / "toolbox/common.css", "toolbox/common.css")
        archive.write(ROOT / "LICENSE", "LICENSE")
        archive.write(SITE / "assets/icon.png", "assets/icon.png")
        for filename in ASSETS:
            path = "separate/" + filename
            if filename == "index.html":
                html = (SITE / path).read_text(encoding="utf-8")
                if toolbox:
                    html = html.replace('href="../tool"', 'href="../"')
                else:
                    html = html.replace('<a class="back" href="../tool">工具箱</a>', '')
                    html = html.replace('href="https://bandbuddy.cn/"', 'href="../"')
                if bundled:
                    html = html.replace('<html lang="zh-CN">', '<html lang="zh-CN" data-bundled>')
                    if "data-bundled" not in html:
                        raise ValueError("Check the offline packaging of separate/index.html")
                archive.writestr(path, html)
            else:
                archive.write(SITE / path, path)
        if bundled:
            archive.write(SITE / WEIGHT, WEIGHT, compress_type=ZIP_STORED)
    print(output, output.stat().st_size, "bytes")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--bundled", action="store_true", help="Include verified weights and disable mirror requests")
    mode.add_argument("--toolbox", action="store_true", help="Package a standalone toolbox and its tools")
    mode.add_argument("--website", action="store_true", help="Package the official site and toolbox together")
    args = parser.parse_args()
    if args.website:
        package_website()
    else:
        package(args.bundled, args.toolbox)
