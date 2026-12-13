"""Compare the SubRoFormer streaming profiles with 2 s MUSDB18 offline inference."""
import argparse
from contextlib import closing
import json
import os
from pathlib import Path
from shutil import which
import subprocess
import sys
from time import perf_counter

import numpy as np


ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "output/realtime-stems"
sys.path.insert(0, str(ROOT / "python/worker"))
from realtime_model import CHECKSUM, PROFILES, RATE, STEMS, Separator
from realtime_sprime import CHECKSUM as STREAM_HASH, LIMITS, StreamingSeparator


def decode_stems(path):
    # MUSDB18 stream order is mixture, drums, bass, other, vocals.
    binary_name = "ffmpeg.exe" if sys.platform == "win32" else "ffmpeg"
    bundled = ROOT / "resources/bin" / binary_name
    ffmpeg = bundled if bundled.is_file() else which("ffmpeg")
    if ffmpeg is None:
        raise FileNotFoundError("FFmpeg was not found in resources/bin or on PATH")
    streams = {"drums": 1, "bass": 2, "other": 3, "vocals": 4}
    decoded = []
    for name in STEMS:
        raw = subprocess.check_output([
            ffmpeg, "-loglevel", "error",
            "-i", path, "-map", f"0:a:{streams[name]}", "-ar", str(RATE),
            "-ac", "2", "-f", "f32le", "pipe:1",
        ])
        decoded.append(np.frombuffer(raw, "<f4").reshape(-1, 2))
    length = min(map(len, decoded))
    return np.stack([source[:length] for source in decoded], axis=1)


def timed(method, audio, times):
    start = perf_counter()
    result = method(audio)
    times.append(perf_counter() - start)
    return result


def render_offline(separator, mix, times):
    length = len(mix)
    chunk = 2 * RATE
    hop = chunk // 4
    # Upstream scipy.signal.get_window uses a periodic Hamming window.
    window = np.hamming(chunk + 1)[:-1].astype(np.float32)[:, None]
    result = np.zeros((length + chunk, len(STEMS) * 2), np.float32)
    weight = np.zeros((length + chunk, 1), np.float32)
    final_start = ((max(length - chunk, 0) + hop - 1) // hop) * hop
    for start in range(0, final_start + 1, hop):
        block = mix[start:start + chunk]
        prediction = timed(separator.estimate, np.pad(block, ((0, chunk - len(block)), (0, 0))), times)
        end = start + chunk
        result[start:end] += prediction * window
        weight[start:end] += window
    return result[:length] / weight[:length]


def render_stream(separator, profile, mix, times):
    separator.reset(profile)
    hop, future = separator.hop, separator.future
    length = len(mix)
    padded_length = ((length + hop - 1) // hop) * hop + future
    padded = np.pad(mix, ((0, padded_length - length), (0, 0)))
    # Match the production worker's lookahead priming and centre extraction.
    separator.window[-future:] = padded[:future]
    blocks = [timed(separator.step, padded[start:start + hop], times)
              for start in range(future, padded_length, hop)]
    return np.concatenate(blocks)[:length]


def render_sprime(separator, mix, times):
    separator.reset()
    hop = separator.hop
    # Drain the analysis and synthesis delay with silence, preserving sample zero.
    blocks = []
    emitted = 0
    for start in range(0, len(mix) + 3 * hop, hop):
        audio = mix[start:start + hop]
        block = timed(separator.step, np.pad(audio, ((0, hop - len(audio)), (0, 0))), times)
        emitted += len(block)
        blocks.append(block)
        if emitted >= len(mix):
            return np.concatenate(blocks)[:len(mix)]
    raise RuntimeError("Incomplete S′ v2 output")


def energy(audio):
    return float(np.vdot(audio, audio))


def db_ratio(numerator, denominator):
    floor = 1e-20
    return 10 * np.log10(max(numerator, floor) / max(denominator, floor))


def score(prediction, sources):
    # Score equal interiors so initial priming and final padding do not dominate.
    interior = slice(RATE // 2, -RATE // 2)
    prediction = prediction[interior].reshape(-1, len(STEMS), 2).astype(np.float64)
    sources = sources[interior].astype(np.float64)
    estimate = prediction.transpose(0, 2, 1).reshape(-1, len(STEMS))
    reference = sources.transpose(0, 2, 1).reshape(-1, len(STEMS))
    estimate -= estimate.mean(axis=0)
    reference -= reference.mean(axis=0)

    # A single scale per stereo source is shared across both channels.
    reference_energy = np.sum(reference ** 2, axis=0)
    fit = np.linalg.lstsq(reference, estimate, rcond=None)[0]
    sisdr = {}
    interference = {}
    for index, stem in enumerate(STEMS):
        expected = reference[:, index]
        actual = estimate[:, index]
        if reference_energy[index] < 1e-12:
            sisdr[stem] = None
            interference[stem] = None
            continue
        scaled = expected * (np.dot(expected, actual) / reference_energy[index])
        sisdr[stem] = db_ratio(energy(scaled), energy(actual - scaled))
        fitted_target = expected * fit[index, index]
        fitted_interference = reference @ fit[:, index] - fitted_target
        interference[stem] = db_ratio(energy(fitted_interference), energy(fitted_target))

    drum_index = STEMS.index("drums")
    bed_indexes = [index for index, name in enumerate(STEMS) if name != "drums"]
    drum_bleed = None
    if reference_energy[drum_index] >= 1e-12:
        drum_gain = fit[drum_index, bed_indexes].sum()
        drum_bleed = db_ratio(drum_gain ** 2, 1.0)
    mix = sources.sum(axis=1)
    return {
        "si_sdr_db": sisdr,
        "interference_to_target_db": interference,
        "drum_bleed_to_drum_reference_db": drum_bleed,
        "reconstruction_snr_db": db_ratio(energy(mix), energy(mix - prediction.sum(axis=1))),
    }


def median(values):
    present = [value for value in values if value is not None]
    return round(float(np.median(present)), 3) if present else None


def summarize(tracks):
    methods = {}
    for method in ("offline", *PROFILES):
        rows = [track[method] for track in tracks.values() if method in track]
        if not rows:
            continue
        methods[method] = {
            key: {stem: median([row[key][stem] for row in rows]) for stem in STEMS}
            for key in ("si_sdr_db", "interference_to_target_db")
        }
        methods[method].update({
            key: median([row[key] for row in rows]) for key in (
                "drum_bleed_to_drum_reference_db", "reconstruction_snr_db",
                "compute_realtime_factor", "call_ms_median", "call_ms_p95",
            )
        })
        methods[method]["track_count"] = len(rows)
    return methods


def main():
    if sys.platform == "darwin":
        model_root = Path.home() / "Library/Application Support/BandBuddy/envs/models"
    else:
        model_root = Path(os.getenv("LOCALAPPDATA", ".")) / "BandBuddy/envs/models"
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model-root", type=Path, default=model_root)
    parser.add_argument("--inputs", type=Path, default=DATA / "musdb-test")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--device", choices=("cuda", "mps", "cpu", "metal", "vulkan"))
    parser.add_argument("--sprime", type=Path, help="Use S′ v2 next to this native audio host library")
    parser.add_argument("--limit", type=int)
    parser.add_argument("--resume", action="store_true", help="Reuse saved methods with unchanged profile windows")
    args = parser.parse_args()
    if args.output is None:
        args.output = DATA / ("sprime-quality.json" if args.sprime else "subroformer-quality.json")

    paths = sorted(args.inputs.glob("*.stem.mp4"))[:args.limit]
    if not paths:
        parser.error(f"No MUSDB18 excerpts found in {args.inputs}")
    if args.sprime:
        if args.resume:
            parser.error("--resume requires the Base model")
        args.device = args.device or ("metal" if sys.platform == "darwin" else "vulkan")
        tracks = {}
        report = {"model_sha256": STREAM_HASH, "device": args.device, "sample_rate_hz": RATE,
                  "streaming_hop_ms": {p: v[0] for p, v in LIMITS.items()},
                  "score_trim_seconds_per_edge": 0.5, "tracks": tracks}
        for profile in LIMITS:
            with closing(StreamingSeparator(args.model_root, args.device, profile, args.sprime)) as separator:
                for _ in range(30):
                    separator.step(np.zeros((separator.hop, 2), np.float32))
                measure(args, paths, tracks, report, separator, [profile])
        return
    args.device = args.device or ("mps" if sys.platform == "darwin" else "cuda")
    if args.device == "mps":
        import torch

        if not torch.backends.mps.is_available():
            parser.error("MPS is unavailable in this PyTorch runtime")
    separator = Separator(args.model_root, args.device, "lowLatency")
    gpu_name = separator.torch.cuda.get_device_name() if args.device == "cuda" else None
    print(f"Loaded {gpu_name or args.device}, {len(paths)} excerpts", flush=True)
    for size in sorted({2 * RATE, *(sum(PROFILES[name][:3]) * RATE // 1000 for name in PROFILES)}):
        prediction = separator.estimate(np.zeros((size, 2), np.float32))
        if not np.isfinite(prediction).all():
            raise ValueError(f"Invalid inference output for window of {size} samples")

    tracks = {}
    profile_windows = {name: list(values[:3]) for name, values in PROFILES.items()}
    report = {
        "model_sha256": CHECKSUM,
        "device": args.device,
        "gpu_name": gpu_name,
        "torch": separator.torch.__version__,
        "sample_rate_hz": RATE,
        "offline_reference": "2 s chunks, 75% overlap, Hamming-windowed overlap-add",
        "offline_reference_source": "https://github.com/ArchiMickey/SubRoformer/blob/bf4e35aff7905c8cd43b8d7365ffd1bcc7d1df02/subroformer/inference/engine.py",
        "streaming_history_hop_lookahead_ms": profile_windows,
        "score_trim_seconds_per_edge": 0.5,
        "mix": "Sum of the four independently decoded MUSDB18 reference stems",
        "interference_to_target_db": "Joint least-squares reference interference power relative to fitted target; lower is better",
        "drum_bleed_to_drum_reference_db": "Partial-regression drum component in the sum of estimated non-drum stems, relative to the original drum stem; lower is better",
        "tracks": tracks,
    }
    if args.resume:
        previous = json.loads(args.output.read_text(encoding="utf-8"))
        for key, expected in report.items():
            if key not in {"tracks", "streaming_history_hop_lookahead_ms"} and previous.get(key) != expected:
                raise ValueError(f"Cannot resume a report with different {key}: {args.output}")
        tracks.update(previous["tracks"])
        profile_history = previous.get("profile_history", {})
        for method, old_window in previous["streaming_history_hop_lookahead_ms"].items():
            if old_window == profile_windows.get(method):
                continue
            superseded = {name: row.pop(method) for name, row in tracks.items() if method in row}
            if superseded:
                profile_history.setdefault(method, []).append({
                    "history_hop_lookahead_ms": old_window,
                    "tracks": superseded,
                })
        if profile_history:
            report["profile_history"] = profile_history

    measure(args, paths, tracks, report, separator, ("offline", *PROFILES))


def measure(args, paths, tracks, report, separator, methods):
    for path in paths:
        rows = tracks.setdefault(path.name, {})
        pending = [method for method in methods if method not in rows]
        if not pending:
            continue
        sources = decode_stems(path)
        mix = sources.sum(axis=1)
        seconds = len(mix) / RATE
        if seconds <= 1:
            raise ValueError(f"Excerpt is too short to score: {path}")
        if rows.setdefault("duration_seconds", seconds) != seconds:
            raise ValueError(f"Cannot resume after excerpt length changed: {path}")
        for method in pending:
            times = []
            if args.sprime:
                prediction = render_sprime(separator, mix, times)
            elif method == "offline":
                prediction = render_offline(separator, mix, times)
            else:
                prediction = render_stream(separator, method, mix, times)
            if not np.isfinite(prediction).all():
                raise ValueError(f"Invalid {method} output for {path.name}")
            rows[method] = {
                **score(prediction, sources),
                "inference_calls": len(times),
                "compute_seconds": sum(times),
                "compute_realtime_factor": sum(times) / seconds,
                "call_ms_median": np.median(times) * 1000,
                "call_ms_p95": np.percentile(times, 95) * 1000,
            }
            report["medians"] = summarize(tracks)
            args.output.parent.mkdir(parents=True, exist_ok=True)
            temporary = args.output.with_suffix(".tmp")
            temporary.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf-8")
            temporary.replace(args.output)
            print(f"{path.name} {method} {rows[method]['compute_realtime_factor']:.2f}x", flush=True)


if __name__ == "__main__":
    main()
