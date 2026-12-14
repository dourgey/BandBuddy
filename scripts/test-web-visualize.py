"""Check packed instrument sizes, GLB geometry and the visualizer request sequence."""
import argparse
import gzip
import hashlib
import json
import struct
from pathlib import Path
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]


def geometry(data):
    length = struct.unpack_from("<I", data, 12)[0]
    doc = json.loads(data[20:20 + length])
    binary = data[28 + length:]
    assert len(binary) == doc.pop("buffers")[0]["byteLength"]
    textures = {item["bufferView"] for item in doc["images"]}
    chunks = []
    for i, view in enumerate(doc.pop("bufferViews")):
        start = view.get("byteOffset", 0)
        end = start + view["byteLength"]
        assert start % 4 == 0 and end <= len(binary)
        if i not in textures:
            chunks.append(binary[start:end])
    return doc, chunks


def check_package():
    with ZipFile(ROOT / "output/BandBuddy-Website.zip") as archive:
        app = archive.read("guitar/app.js").decode()
        for source in sorted((ROOT / "site/guitar/models").glob("*.glb")):
            path = "guitar/models/" + source.name
            original, packed = source.read_bytes(), archive.read(path)
            wire = archive.read(path + ".gz")
            assert gzip.decompress(wire) == packed
            assert geometry(packed) == geometry(original), path
            assert source.name + "?v=" + hashlib.sha256(packed).hexdigest()[:16] in app
            before = len(gzip.compress(original, compresslevel=6))
            assert len(wire) < before, path
            print(source.name, before, "->", len(wire), "bytes")


def check_page(url, channel):
    from playwright.sync_api import sync_playwright

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel=channel)
        page = browser.new_page(viewport={"width": 390, "height": 844})
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(url + "?mode=grid&model=drums", wait_until="networkidle")
        assert page.locator("#tab-name").inner_text() == "鼓组五线谱"
        resources = "() => performance.getEntriesByType('resource')"
        grid = page.evaluate(resources)
        assert any("drum-score.js" in r["name"] for r in grid)
        assert not any(".glb" in r["name"] or "three.js" in r["name"] for r in grid)
        for cached in (False, True):
            if cached:
                page.goto("about:blank")
                page.goto(url + "?model=drums")
            else:
                page.locator('[data-mode="3d"]').click()
            page.locator("#stage .view canvas").first.wait_for(timeout=90000)
            entries = page.evaluate(resources)
            model, = [r for r in entries if ".glb" in r["name"]]
            three, = [r for r in entries if "/vendor/three.js" in r["name"]]
            assert "/tama.glb" in model["name"]
            assert not any("guitar3d.js" in r["name"] for r in entries)
            if cached:
                assert model["transferSize"] == three["transferSize"] == 0
            else:
                assert model["startTime"] < three["responseEnd"]
            print("cached" if cached else "cold", round(model["duration"]), "ms", model["transferSize"], "bytes")
        assert not errors, errors
        browser.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", help="Also check a published /visualize URL with caching enabled")
    parser.add_argument("--channel", default="chrome")
    args = parser.parse_args()
    check_package()
    if args.url:
        check_page(args.url, args.channel)
