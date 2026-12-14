"""Check the homepage request budget, cached navigation and three-stem audio handoff."""
import argparse
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


# Capture the actual buffers and schedule. Replay each stem on a separate offline
# channel, then compare samples before and after the handoff to the original track.
CAPTURE = """window.starts = []
const start = AudioBufferSourceNode.prototype.start
AudioBufferSourceNode.prototype.start = function(when, from, length) {
  window.starts.push({when, from, length, buffer: this.buffer})
  return start.apply(this, arguments)
}"""

COMPARE = """async () => {
  const clips = window.starts.slice()
  const rate = clips[0].buffer.sampleRate
  const context = new OfflineAudioContext(3, 6 * rate, rate)
  const merger = context.createChannelMerger(3)
  merger.connect(context.destination)
  clips.forEach(({when, from, length, buffer}, i) => {
    const source = context.createBufferSource()
    source.buffer = buffer
    source.connect(merger, 0, i % 3)
    source.start(when - clips[0].when, from, length)
  })
  const rendered = await context.startRendering()
  let maxError = 0
  for (let channel = 0; channel < 3; channel++) {
    const audio = rendered.getChannelData(channel)
    const reference = clips[channel + 3].buffer.getChannelData(0)
    for (let i = 0; i < audio.length; i++) {
      maxError = Math.max(maxError, Math.abs(audio[i] - reference[i]))
    }
  }
  return maxError
}"""


def check(browser, url, width, height, cached):
    context = browser.new_context(viewport={"width": width, "height": height}, reduced_motion="reduce")
    page = context.new_page()
    errors, requests = [], []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" else None)
    page.on("request", lambda req: requests.append(urlsplit(req.url).path))
    page.add_init_script(CAPTURE)
    page.goto(url)
    expect(page.locator("#hero-title")).to_contain_text("把音乐拆开")
    expect(page.locator("#instrument-particles")).to_have_attribute(
        "data-particles", "23255" if width > 760 else "14518"
    )
    page.wait_for_load_state("networkidle")
    assert not any(path.endswith((".mp3", ".glb", ".safetensors", "/practice-room.webp",
                                  "/crossed-instruments.webp")) for path in requests), requests
    print(width, "initial transfer", page.evaluate("""performance.getEntries()
        .reduce((sum, entry) => sum + (entry.transferSize || 0), 0)"""), "bytes")
    if cached:
        page.goto("about:blank")
        page.goto(url)
        expect(page.locator("canvas[data-scene]")).to_be_visible()
        page.wait_for_load_state("networkidle")
        transfers = page.evaluate("""performance.getEntriesByType('resource')
            .filter(e => e.transferSize > 0).map(e => e.name)""")
        assert not transfers, transfers

    session = context.new_cdp_session(page)
    session.send("Network.enable")
    session.send("Network.emulateNetworkConditions", {
        "offline": False, "latency": 150, "downloadThroughput": 200000, "uploadThroughput": 100000,
    })
    page.locator(".play").click()
    expect(page.locator(".play.playing")).to_be_visible(timeout=15000)
    page.locator('[data-stem="bass"]').click()
    expect(page.locator('[data-stem="bass"]')).to_have_attribute("aria-pressed", "true")
    expect(page.locator("#elapsed")).to_have_text("00:05", timeout=12000)
    page.locator(".play").click()
    audio = [path for path in requests if path.endswith(".mp3")]
    assert len(audio) == len(set(audio)) == 3, audio
    assert page.evaluate("starts.length") == 6, "Expected three intros and three full tracks"
    max_error = page.evaluate(COMPARE)
    assert max_error < 1e-6, max_error
    assert not errors, errors
    print(width, "max sample error", max_error)
    context.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", default="http://127.0.0.1:8766/")
    parser.add_argument("--channel", default="chrome", choices=("chrome", "msedge"))
    parser.add_argument("--cached", action="store_true", help="Require production cache headers")
    args = parser.parse_args()
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel=args.channel, args=["--mute-audio"])
        for viewport in ((1440, 900), (390, 844)):
            check(browser, args.url, *viewport, args.cached)
        browser.close()
    print("PASS", args.channel)
