"""Prepare and analyze marked reference music for the separate WASAPI QA recorder."""
import argparse
import json
import math
from pathlib import Path
import struct
import subprocess
import threading
import time
import wave

import numpy as np

RATE = 48000
STATES = ("neutral", "neutral", "drums_muted", "neutral")
GAP = 5
MUSIC_SECONDS = 4
MUSIC_OFFSET = .75
MARKER_SECONDS = .35
MAX_DELAY = 3.
ROOT = Path(__file__).resolve().parents[1]


def marker():
    t = np.arange(round(RATE * MARKER_SECONDS)) / RATE
    phase = 2 * np.pi * (380 * t + 0.5 * 2000 * t ** 2)
    return .045 * (np.sin(phase) + .4 * np.sin(2 * phase)) * np.sin(np.pi * t / MARKER_SECONDS) ** 2


def decode_excerpt(reference, offset, stream):
    ffmpeg = ROOT / "resources/bin/ffmpeg.exe"
    raw = subprocess.check_output([str(ffmpeg), "-v", "error", "-ss", str(offset), "-i", str(reference),
                                   "-map", f"0:a:{stream}", "-t", str(MUSIC_SECONDS), "-ac", "2", "-ar", str(RATE),
                                   "-f", "f32le", "-"])
    return np.frombuffer(raw, dtype="<f4").reshape(-1, 2).copy()


def prepare(reference, output, offset, drum_stream=None):
    music = decode_excerpt(reference, offset, 0)
    if len(music) != RATE * MUSIC_SECONDS or not np.all(np.isfinite(music)) or np.max(np.abs(music)) < 1e-5:
        raise ValueError("Reference music must contain four seconds of audible audio at the selected offset")
    scale = .08 / np.max(np.abs(music))
    music *= scale
    edge = np.linspace(0, 1, RATE // 100)[:, None]
    music[:len(edge)] *= edge
    music[-len(edge):] *= edge[::-1]
    take = np.zeros((round(RATE * (MUSIC_OFFSET + MUSIC_SECONDS + GAP)), 2), dtype=np.float32)
    signal = marker()
    take[:len(signal)] = signal[:, None]
    start = round(MUSIC_OFFSET * RATE)
    take[start:start + len(music)] = music
    pcm = np.vstack((np.zeros((RATE * 5, 2)), *([take] * len(STATES))))
    with wave.open(str(output), "wb") as target:
        target.setparams((2, 2, RATE, 0, "NONE", "not compressed"))
        target.writeframes(np.rint(pcm * 32767).astype("<i2").tobytes())
    if drum_stream is not None:
        drum = decode_excerpt(reference, offset, drum_stream) * scale
        if drum.shape != music.shape or not np.all(np.isfinite(drum)):
            raise ValueError("Reference drum stream must match the full mix excerpt")
        inner = slice(RATE // 2, -RATE // 2)
        ground_truth = envelope(music[inner]) - envelope((music - drum)[inner])
        output.with_suffix(".drums.json").write_text(json.dumps({"envelopeDelta": ground_truth.tolist()}), encoding="utf-8")
    take_seconds = len(take) / RATE
    print(json.dumps({
        "seconds": len(pcm) / RATE, "peakDbfs": float(20 * np.log10(np.max(np.abs(pcm)))),
        "schedule": [{"markerSeconds": 5 + i * take_seconds,
                      "musicSeconds": 5 + i * take_seconds + MUSIC_OFFSET, "mixer": state}
                     for i, state in enumerate(STATES)],
        "muteAtPlayerSeconds": 23.5, "unmuteAtPlayerSeconds": 33.5,
    }, indent=2))


def read_capture(path):
    data = path.read_bytes()
    if data[:8] != b"BBWASP01":
        raise ValueError(f"Unrecognized capture format in {path}")
    packets = []
    cursor, bad_timestamps, discontinuities = 8, 0, 0
    while cursor < len(data):
        if len(data) - cursor < 16:
            raise ValueError(f"Truncated packet header in {path}")
        qpc, frames, flags = struct.unpack_from("<QII", data, cursor)
        cursor += 16
        if not frames or len(data) - cursor < frames * 8:
            raise ValueError(f"Truncated packet data in {path}")
        if not qpc or flags & 4:
            bad_timestamps += 1
        else:
            discontinuities += bool(flags & 1 and packets)
            packets.append((qpc, np.frombuffer(data, dtype="<f4", count=frames * 2, offset=cursor).reshape(-1, 2)))
        cursor += frames * 8
    if not packets:
        raise ValueError(f"No valid WASAPI clock samples in {path}")
    origin = packets[0][0]
    indices = [round((stamp - origin) * RATE / 1e7) for stamp, _ in packets]
    if any(right < left for left, right in zip(indices, indices[1:])):
        raise ValueError(f"Non-monotonic WASAPI timestamps in {path}")
    length = indices[-1] + len(packets[-1][1])
    if length > RATE * 130:
        raise ValueError(f"Implausible QPC span in {path}")
    samples = np.zeros((length, 2), dtype=np.float32)
    for position, (_, packet) in zip(indices, packets):
        samples[position:position + len(packet)] = packet
    if not np.all(np.isfinite(samples)):
        raise ValueError(f"Invalid PCM in {path}")
    return origin / 1e7, samples, {"timestampErrors": bad_timestamps, "discontinuities": discontinuities}


def match(samples, target, lower, upper):
    """Find the strongest normalized positive match at a starting sample in the closed interval."""
    lower = max(0, lower)
    upper = min(len(samples) - len(target), upper)
    if upper < lower:
        raise ValueError("Capture does not cover the requested match interval")
    values = samples[lower:upper + len(target)]
    length = 1 << (len(values) + len(target) - 2).bit_length()
    corr = np.fft.irfft(np.fft.rfft(values, length) * np.fft.rfft(target[::-1], length), length)
    power = np.r_[0., np.cumsum(values * values, dtype=np.float64)]
    local_power = power[len(target):] - power[:-len(target)]
    usable = local_power > max(1e-10, np.max(local_power) * 1e-4)
    if not np.any(usable):
        raise ValueError("The marker interval contains no measurable signal")
    scores = np.full(len(local_power), -1.)
    scores[usable] = corr[len(target) - 1:len(values)][usable] / np.sqrt(local_power[usable] * np.dot(target, target))
    best = int(np.argmax(scores))
    return lower + best, min(1., float(scores[best]))


def rms(samples):
    return float(np.sqrt(np.mean(np.square(samples, dtype=np.float64))))


def envelope(samples):
    frames = RATE // 100
    return np.sqrt(np.mean(np.square(samples.reshape(-1, frames, 2), dtype=np.float64), axis=1))


def envelope_correlation(reference, measured):
    if not np.std(reference) or not np.std(measured):
        return 0.
    return float(np.corrcoef(reference.ravel(), measured.ravel())[0, 1])


def analyze(directory, drums_reference=None):
    source_time, source, source_errors = read_capture(directory / "source.bbcap")
    output_time, output, output_errors = read_capture(directory / "output.bbcap")
    source_mono, output_mono = source.mean(axis=1), output.mean(axis=1)
    signal = marker().astype(np.float32)
    step = round((MUSIC_OFFSET + MUSIC_SECONDS + GAP) * RATE)
    # Find the complete marker train on a coarse grid before searching at full resolution.
    stride = 4
    pattern = np.zeros((step * (len(STATES) - 1) + len(signal)) // stride, dtype=np.float32)
    for index in range(len(STATES)):
        at = index * step // stride
        pattern[at:at + len(signal) // stride] = signal[::stride]
    base, _ = match(source_mono[::stride], pattern, 0, len(source_mono) // stride)
    base *= stride
    metrics, source_takes, output_takes = [], [], []
    # Avoid the marker and any adjacent model transition when comparing repeated music.
    skip = round((MUSIC_OFFSET + .5) * RATE)
    segment = round((MUSIC_SECONDS - 1.) * RATE)
    for i, state in enumerate(STATES):
        expected = base + i * step
        at_source, source_correlation = match(source_mono, signal, expected - RATE // 5, expected + RATE // 5)
        relative = round((source_time - output_time) * RATE) + at_source
        at_output, output_correlation = match(output_mono, signal, relative, relative + round(MAX_DELAY * RATE))
        if source_correlation < .75 or output_correlation < .35:
            raise ValueError(f"Take {i + 1} has weak marker correlation ({source_correlation:.2f}, {output_correlation:.2f})")
        latency_ms = (output_time - source_time + (at_output - at_source) / RATE) * 1000
        source_take = source[at_source + skip:at_source + skip + segment]
        if len(source_take) != segment:
            raise ValueError("Capture ends before the last source excerpt")
        source_takes.append(source_take)
        output_start = at_output + skip
        output_take = output[output_start:output_start + segment]
        if len(output_take) != segment or rms(output_take) < 1e-5:
            raise ValueError("Capture ends early or has no output music")
        output_takes.append(output_take)
        metrics.append({"take": i + 1, "mixer": state, "sourceMarkerCorrelation": source_correlation,
                        "outputMarkerCorrelation": output_correlation, "latencyMs": latency_ms,
                        "outputRmsDbfs": 20 * math.log10(rms(output_take))})
    source_shapes = [envelope(take) for take in source_takes]
    output_shapes = [envelope(take) for take in output_takes]
    for metric, source_shape, output_shape in zip(metrics, source_shapes, output_shapes):
        metric["musicEnvelopeCorrelation"] = envelope_correlation(source_shape, output_shape)
    source_change = max(rms(item - source_shapes[0]) for item in source_shapes[1:]) / rms(source_shapes[0])
    reference = output_shapes[0]
    baseline_change = max(rms(output_shapes[i] - reference) for i in (1, 3)) / rms(reference)
    muted_change = min(rms(output_shapes[2] - output_shapes[i]) for i in (0, 1, 3)) / rms(reference)
    signal_changed = source_change < .20 and baseline_change < .20 and muted_change >= max(.05, 2 * baseline_change)
    result = {"takes": metrics, "source": source_errors, "output": output_errors, "sourceRepeatNrmse": source_change,
              "neutralRepeatNrmse": baseline_change, "mutedVsNeutralNrmse": muted_change,
              "drumMuteOutputChangeVerified": signal_changed,
              "neutralMusicVerified": all(take["musicEnvelopeCorrelation"] >= .5 for take in metrics if take["mixer"] == "neutral"),
              "positiveMarkerLatency": all(0 < take["latencyMs"] < MAX_DELAY * 1000 for take in metrics)}
    if drums_reference is not None:
        expected = np.array(json.loads(drums_reference.read_text(encoding="utf-8"))["envelopeDelta"])
        measured = np.mean([output_shapes[i] for i in (0, 1, 3)], axis=0) - output_shapes[2]
        if expected.shape != measured.shape or not np.all(np.isfinite(expected)) or not np.std(expected):
            raise ValueError("Invalid or uninformative reference drum envelope")
        result["groundTruthDrumDeltaCorrelation"] = envelope_correlation(expected, measured)
    return result


def run_capture(args):
    # The page owner writes this cue only after qualifying and starting the
    # audio session. Avoid opening an endpoint before that handoff.
    if args.start_cue.exists() or (args.capture_directory / "source.bbcap").exists() or (args.capture_directory / "output.bbcap").exists():
        raise ValueError("Use a new capture directory and playback cue")
    deadline = time.monotonic() + args.wait_seconds
    while not args.page_cue.is_file():
        if time.monotonic() >= deadline:
            raise TimeoutError("Timed out waiting for the page to start")
        time.sleep(.1)
    output = args.output
    if output == "worker":
        pid = json.loads(args.page_cue.read_text(encoding="utf-8"))["workerPid"]
        if type(pid) is not int or pid <= 0:
            raise ValueError("Page cue did not identify the audio worker process")
        output = f"pid:{pid}"

    capture = subprocess.Popen([str(args.exe), args.source, output, "60", str(args.capture_directory)],
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace")
    ready = threading.Event()

    def report():
        for line in capture.stdout:
            print(line, end="", flush=True)
            if line.startswith("Recording both"):
                ready.set()

    reporter = threading.Thread(target=report)
    reporter.start()
    try:
        while not ready.wait(.1):
            if capture.poll() is not None:
                raise RuntimeError("Capture exited before both endpoints opened")
            if time.monotonic() >= deadline:
                raise TimeoutError("Timed out while opening capture endpoints")
        subprocess.run([str(args.exe), "--play", args.source, str(args.marked_wav), str(args.start_cue)],
                       check=True, timeout=50)
        if capture.wait(timeout=65):
            raise RuntimeError("WASAPI loopback capture failed")
    finally:
        if capture.poll() is None:
            capture.terminate()
            capture.wait()
        reporter.join()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    prep = commands.add_parser("prepare")
    prep.add_argument("music", type=Path)
    prep.add_argument("out_wav", type=Path)
    prep.add_argument("--offset", type=float, default=0)
    prep.add_argument("--drum-stream", type=int, help="Zero-based audio stream index of the ground-truth drum stem")
    check = commands.add_parser("analyze")
    check.add_argument("capture_directory", type=Path)
    check.add_argument("--drums-reference", type=Path)
    route = commands.add_parser("run", help="Record two endpoints and play on the source after a page cue")
    route.add_argument("exe", type=Path)
    route.add_argument("marked_wav", type=Path)
    route.add_argument("capture_directory", type=Path)
    route.add_argument("page_cue", type=Path)
    route.add_argument("start_cue", type=Path)
    route.add_argument("--source", default="UU")
    route.add_argument("--output", default="Realtek", help="Endpoint name, or 'worker' to get the worker PID from the page cue")
    route.add_argument("--wait-seconds", type=int, default=600)
    args = parser.parse_args()
    if args.command == "prepare":
        if args.offset < 0:
            parser.error("Offset must be nonnegative")
        prepare(args.music, args.out_wav, args.offset, args.drum_stream)
        return 0
    if args.command == "run":
        run_capture(args)
        return 0
    result = analyze(args.capture_directory, args.drums_reference)
    print(json.dumps(result, indent=2))
    return 0 if all(result[key] for key in ("drumMuteOutputChangeVerified", "neutralMusicVerified", "positiveMarkerLatency")) else 1


if __name__ == "__main__":
    raise SystemExit(main())
