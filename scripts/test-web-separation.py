"""On-device browser regression test. Requires Playwright and a WebGPU browser."""
import argparse
from array import array
from functools import partial
import hashlib
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import math
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from urllib.parse import urlsplit
import wave

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
WEIGHT = ROOT / "site/separate/models/perceptual-fp16.safetensors"
MIRROR = "https://modelscope.cn/models/Zzzzzzorz/BandBuddy-Models/resolve/srf-v1.0/subroformer_base_4stem_1400000_ema_perceptual_finetuned_200000_fp16.safetensors"


class Handler(SimpleHTTPRequestHandler):
    def end_headers(self):
        connect = "'self'"
        if self.path == "/separate/worker.js":
            connect += " https://modelscope.cn https://*.modelscope.cn"
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
                         f"font-src 'self'; connect-src {connect}; object-src 'none'; base-uri 'self'; "
                         "frame-ancestors 'none'; form-action 'none'")
        super().end_headers()

    def log_message(self, format, *args):
        pass


def check_exports(page, folder):
    # The bundled six-second instrumental mix should give nearly silent vocals.
    # Independently check duration, channel layout, track order and energy.
    levels = {}
    for name in ("人声", "鼓", "贝斯", "其他乐器"):
        with page.expect_download() as event:
            page.get_by_label(f"下载{name} WAV").click()
        file = folder / (name + ".wav")
        event.value.save_as(file)
        with wave.open(str(file), "rb") as stream:
            assert (stream.getframerate(), stream.getsampwidth(), stream.getnchannels()) == (48000, 2, 2)
            assert stream.getnframes() == 6 * 48000
            pcm = array("h", stream.readframes(stream.getnframes()))
            assert len(pcm) == 6 * 48000 * 2
            levels[name] = math.sqrt(sum(i * i for i in pcm) / len(pcm)) / 32768
    assert levels["人声"] < 0.002, levels
    assert all(0.015 < levels[name] < 0.09 for name in ("鼓", "贝斯", "其他乐器")), levels
    assert len(set(levels.values())) == 4
    print("RMS", levels)


def run(browser, url, folder, modelscope):
    context = browser.new_context()
    requests, errors = [], []
    context.on("request", lambda r: requests.append((r.method, r.url.split("?")[0])))
    if not modelscope:
        # Simulate a truncated mirror response without a live network dependency.
        context.route(MIRROR, lambda route: route.fulfill(body=b"bad", headers={"Access-Control-Allow-Origin": "*"}))
    page = context.new_page()
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(url + "separate/")
    page.evaluate("""async () => {
        await navigator.serviceWorker.ready
        if (!navigator.serviceWorker.controller) await new Promise(r => navigator.serviceWorker.oncontrollerchange = r)
    }""")
    def open_cache():
        page.get_by_role("button", name="使用帮助").click()
        page.locator("#manage").click()

    check_copy = """() => {
        const check = () => {
            const content = document.body.textContent + document.querySelector('[name="description"]').content
            if (/模型|魔搭|权重|subroformer|modelscope|fp16/i.test(content)) window.copyLeak = true
        }
        check()
        new MutationObserver(check).observe(document.body, {characterData: true, subtree: true, childList: true})
    }"""
    page.evaluate(check_copy)
    expect(page.locator("#choose")).to_be_visible()
    open_cache()
    expect(page.locator("#cache-detail")).to_have_text("尚未缓存")
    page.locator("#download-model").click()
    expect(page.locator("#cache-detail")).to_contain_text("已缓存", timeout=180000 if modelscope else 30000)
    assert requests.count(("GET", MIRROR)) == 1, requests
    local = url + "separate/models/perceptual-fp16.safetensors"
    assert requests.count(("GET", local)) == (0 if modelscope else 1), requests
    network_count = len(requests)
    page.locator("#model-file").set_input_files({"name": "bad.safetensors", "mimeType": "application/octet-stream", "buffer": b"bad"})
    expect(page.locator("#cache-error")).to_contain_text("文件不匹配")
    assert not page.evaluate("Boolean(window.copyLeak)")
    page.keyboard.press("Escape")

    context.set_offline(True)
    page.reload()
    page.evaluate(check_copy)
    open_cache()
    expect(page.locator("#cache-detail")).to_have_text("已缓存")
    page.keyboard.press("Escape")
    page.locator("#demo").click()
    page.locator("#start").click()
    page.locator("#cancel").click()
    expect(page.locator("#ready")).to_be_visible()
    page.locator("#start").click()
    page.locator("#instructions").click()
    expect(page.locator("#help-dialog")).to_be_visible()
    page.keyboard.press("Escape")
    expect(page.locator('a[download]')).to_have_count(4, timeout=180000)
    assert not page.locator("#error").inner_text(), page.locator("#error").inner_text()
    check_exports(page, folder)
    page.get_by_label("播放鼓", exact=True).click()
    expect(page.locator('.timeline input').first).not_to_have_value("0")
    page.get_by_label("暂停鼓", exact=True).click()
    page.get_by_label("鼓进度").fill("2.5")
    expect(page.get_by_label("人声进度")).to_have_value("2.5")
    page.locator("#reset").click()
    open_cache()
    page.locator("#clear-model").click()
    expect(page.locator("#cache-detail")).to_have_text("尚未缓存")
    page.locator("#model-file").set_input_files(WEIGHT)
    expect(page.locator("#cache-detail")).to_contain_text("已缓存", timeout=30000)
    assert not any(path.endswith(".safetensors") or (path.startswith("https://") and not path.startswith(url))
                   for _, path in requests[network_count:]), requests
    # Edge opens a built-in downloads panel (edge://) for the four WAVs.
    unexpected = [(method, path) for method, path in requests if method != "GET" or not (
        path.startswith((url, "edge://", "chrome://")) or path == MIRROR or
        (modelscope and path.startswith("https://") and (urlsplit(path).hostname or "").endswith(".modelscope.cn"))
    )]
    assert not unexpected, unexpected
    assert not page.evaluate("Boolean(window.copyLeak)")
    assert not errors, errors
    context.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--channel", choices=("chrome", "msedge"), default="chrome")
    parser.add_argument("--modelscope", action="store_true", help="Require a real download from the public mirror")
    parser.add_argument("--live", action="store_true", help="Test the production toolbox over HTTPS")
    args = parser.parse_args()
    with WEIGHT.open("rb") as stream:
        assert hashlib.file_digest(stream, "sha256").hexdigest() == "c0ac06e4a16ce7e765ea6622b7d58bfa58957a03cab0fc42b15387a399c6c177"
    handler = partial(Handler, directory=str(ROOT / "site"))
    with TemporaryDirectory() as temp, sync_playwright() as pw:
        browser = pw.chromium.launch(channel=args.channel)
        try:
            if args.live:
                run(browser, "https://tool.bandbuddy.cn/", Path(temp), args.modelscope)
            else:
                with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
                    Thread(target=server.serve_forever, daemon=True).start()
                    try:
                        run(browser, f"http://127.0.0.1:{server.server_port}/", Path(temp), args.modelscope)
                    finally:
                        server.shutdown()
        finally:
            browser.close()
    print("PASS", args.channel, "ModelScope" if args.modelscope else "fallback")
