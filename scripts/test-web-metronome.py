"""Test real audio render timing and the metronome UI with a Chromium browser."""
import argparse
from playwright.sync_api import expect, sync_playwright

# Render actual worklet output, independently detecting attacks in the waveform.
RENDER = """async () => {
  const results = []
  for (const [sound,bpm] of [['wood',120], ['click',137], ['beep',300]]) {
    const rate = 48000
    const ctx = new OfflineAudioContext(1, 5 * rate, rate)
    await ctx.audioWorklet.addModule('./pulse.js')
    const click = new AudioWorkletNode(ctx,'bandbuddy-pulse',{numberOfInputs:0, outputChannelCount:[1],
      processorOptions:{ running:true, run:1, bpm, sound, meter:'4/4', accents:[true,false,false,false] }})
    click.connect(ctx.destination)
    click.onprocessorerror = () => console.error('Audio render failed')
    const samples = (await ctx.startRendering()).getChannelData(0)
    const peaks = [], start = []
    for (let i = 0; i < samples.length; i++) {
      if (Math.abs(samples[i]) < .02) continue
      start.push(i)
      let peak = 0
      for (let j = i; j < Math.min(samples.length, i + 3000); j++)
        peak = Math.max(peak, Math.abs(samples[j]))
      peaks.push(peak)
      i += rate * .15
    }
    const error = Math.max(...start.map((v, i) => Math.abs(v - start[0] - i * rate * 60 / bpm)))
    results.push({sound, bpm, beats:start.length, error,
      maxPeak:Math.max(...peaks), accent:Math.min(...peaks.filter((_,i)=>i%4===0)) / Math.max(...peaks.filter((_,i)=>i%4!==0))})
  }
  return results
}"""


def check(page, url):
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: errors.append(m.text[:180]) if m.type == "error" else None)
    page.goto(url, timeout=60000)
    expect(page.locator("h1")).to_have_text("节拍器")
    for result in page.evaluate(RENDER):
        print(result)
        assert result["beats"] == {120: 10, 137: 12, 300: 25}[result["bpm"]]
        assert result["error"] <= 5, result
        assert result["maxPeak"] < 1 and result["accent"] > 1.1
    speed = page.locator("#speed")
    toggle = page.locator("#toggle")
    expect(speed).to_have_value("120")
    page.locator("#faster").click()
    expect(speed).to_have_value("121")
    page.locator("#slower").click()
    expect(speed).to_have_value("120")
    page.locator("#dial").press("End")
    expect(speed).to_have_value("300")
    page.locator("#dial").press("Home")
    expect(speed).to_have_value("30")
    box = page.locator("#dial").bounding_box()
    page.mouse.click(box["x"] + box["width"] * .5, box["y"] + 11)
    assert 96 <= int(speed.input_value()) <= 99
    speed.fill("175")
    speed.press("Enter")
    page.locator("#meter").select_option("6/8")
    expect(page.locator("#beats button")).to_have_count(6)
    expect(page.locator('#beats button[aria-pressed="true"]')).to_have_count(2)
    page.locator("#beats button").nth(2).click()
    expect(page.locator('#beats button[aria-pressed="true"]')).to_have_count(3)
    # Count the leading edges, so a poll interval matching the beat period
    # cannot repeatedly fall into the gaps between flashes.
    page.evaluate("""() => {
        window.flashes = 0
        new MutationObserver(records => {
            for (const entry of records) if (entry.target.matches('.lit')) window.flashes++
        }).observe(document.querySelector('#beats'), {attributes:true, attributeFilter:['class'], subtree:true})
    }""")
    def wait_for_beats():
        page.evaluate("""() => new Promise((resolve, reject) => {
            const next = window.flashes + 2
            const checkBeats = () => {
                if (window.flashes >= next) resolve()
                else if (performance.now() - start > 8000) reject(new Error('Missing beat indicators'))
                else requestAnimationFrame(checkBeats)
            }
            const start = performance.now()
            checkBeats()
        })""")

    toggle.click()
    expect(toggle).to_have_text("停止")
    wait_for_beats()
    page.locator("#meter").select_option("3/4")
    page.locator("#sound").select_option("beep")
    page.locator("#volume").fill("42")
    page.locator("#tap").click()
    page.wait_for_timeout(470)
    page.locator("#tap").click()
    assert 80 < int(speed.input_value()) < 140
    wait_for_beats()
    toggle.click()
    expect(toggle).to_have_text("开始")
    expect(page.locator('#beats .lit')).to_have_count(0)
    page.keyboard.press("Space")
    wait_for_beats()
    page.keyboard.press("Space")
    expect(toggle).to_have_text("开始")
    page.reload()
    expect(page.locator("#meter")).to_have_value("3/4")
    expect(page.locator("#volume")).to_have_value("42")
    expect(page.locator("#sound")).to_have_value("beep")
    expect(toggle).to_have_text("开始")
    page.locator("#instructions").click()
    expect(page.locator("dialog")).to_be_visible()
    page.keyboard.press("Escape")
    assert not errors, errors


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", default="http://127.0.0.1:8766/metronome/")
    parser.add_argument("--channel", default="chrome", choices=("chrome", "msedge"))
    args = parser.parse_args()
    with sync_playwright() as p:
        browser = p.chromium.launch(channel=args.channel)
        check(browser.new_page(), args.url)
        browser.close()
    print("PASS", args.channel)
