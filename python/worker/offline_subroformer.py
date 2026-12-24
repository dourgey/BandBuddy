"""Offline SubRoFormer Base inference with bounded, sample-aligned overlap-add."""

from contextlib import ExitStack
import math
import os
from pathlib import Path
import tempfile
from time import perf_counter

import numpy as np
import soundfile as sf
import soxr

from realtime_model import CHECKSUM, RATE, STEMS as MODEL_STEMS, Separator


STEMS = ("vocals", "drums", "bass", "other")
REVISION = "subroformer-base-perceptual-fp16-" + CHECKSUM[:8]
OUTPUT_RATE = 44_100
WINDOW = 2 * RATE
HOP = WINDOW // 4
WIDTH = 2 * len(STEMS)


def model_input(source):
    """Keep one resampler for the entire file, including its delayed tail."""
    resampler = (soxr.ResampleStream(source.samplerate, RATE, 2, quality="HQ")
                 if source.samplerate != RATE else None)
    remaining = source.frames
    while remaining:
        block = source.read(min(remaining, source.samplerate), dtype="float32", always_2d=True)
        if not len(block):
            raise RuntimeError("AUDIO_LENGTH_MISMATCH:input")
        if not np.isfinite(block).all():
            raise RuntimeError("AUDIO_NON_FINITE:input")
        remaining -= len(block)
        if source.channels == 1:
            block = block.repeat(2, axis=1)
        if resampler is not None:
            # A sub-half-sample input at a high source rate would round to
            # zero frames in SOXR. Preserve the first sample and its filter tail.
            if source.frames * 2 * RATE < source.samplerate:
                length = (source.samplerate + RATE - 1) // RATE
                block = np.pad(block, ((0, length - len(block)), (0, 0)))
            block = resampler.resample_chunk(block, last=remaining == 0)
        if len(block):
            yield block


def render(separator, blocks):
    """Match scripts/test-subroformer-quality.py without allocating song-sized arrays."""
    window = np.hamming(WINDOW + 1)[:-1].astype(np.float32)[:, None]
    mix = np.zeros((WINDOW, 2), np.float32)
    accum = np.zeros((WINDOW, WIDTH), np.float32)
    weight = np.zeros((WINDOW, 1), np.float32)
    filled = 0
    emitted = False

    def estimate():
        prediction = separator.estimate(mix)
        if prediction.shape != accum.shape or not np.isfinite(prediction).all():
            raise RuntimeError("INVALID_SUBROFORMER_OUTPUT")
        accum[:] += prediction * window
        weight[:] += window

    for block in blocks:
        offset = 0
        while offset < len(block):
            take = min(WINDOW - filled, len(block) - offset)
            mix[filled:filled + take] = block[offset:offset + take]
            filled += take
            offset += take
            if filled < WINDOW:
                continue
            estimate()
            # Future windows start at HOP, so this prefix is final.
            yield accum[:HOP] / weight[:HOP], False
            emitted = True
            for data in (mix, accum, weight):
                data[:-HOP] = data[HOP:]
                data[-HOP:] = 0
            filled -= HOP

    if not filled:
        raise RuntimeError("AUDIO_SHAPE_INVALID:empty")
    # An exact final window has already contributed its entire tail.
    if not emitted or filled > WINDOW - HOP:
        estimate()
    yield accum[:filled] / weight[:filled], True


def write_stems(source, separator, directory, frames, progress):
    # One eight-channel conversion keeps all four stems in the same sample phase.
    resampler = soxr.ResampleStream(RATE, OUTPUT_RATE, WIDTH, quality="HQ")
    peak = np.zeros(len(MODEL_STEMS))
    total = np.zeros_like(peak)
    energy = np.zeros_like(peak)
    written = 0
    with ExitStack() as stack:
        writers = [
            stack.enter_context(sf.SoundFile(
                directory / f"{stem}.wav", "w", samplerate=OUTPUT_RATE, channels=2,
                format="RF64" if frames * 8 >= 2**32 - 256 else "WAV", subtype="FLOAT",
            )) for stem in MODEL_STEMS
        ]
        for prediction, last in render(separator, model_input(source)):
            audio = resampler.resample_chunk(prediction, last=last)
            if last:
                # Rounding the two sample-rate conversions may differ by a frame.
                remaining = frames - written
                if remaining < 0 or abs(remaining - len(audio)) > 1:
                    raise RuntimeError("AUDIO_LENGTH_MISMATCH:subroformer")
                if remaining > len(audio):
                    audio = np.pad(audio, ((0, remaining - len(audio)), (0, 0)))
                else:
                    audio = audio[:remaining]
            if not len(audio):
                continue
            if not np.isfinite(audio).all():
                raise RuntimeError("AUDIO_NON_FINITE:subroformer")
            values = audio.reshape(-1, len(MODEL_STEMS), 2).astype(np.float64)
            peak = np.maximum(peak, np.abs(values).max(axis=(0, 2)))
            total += values.sum(axis=(0, 2))
            energy += np.square(values).sum(axis=(0, 2))
            for index, writer in enumerate(writers):
                writer.write(audio[:, 2 * index:2 * index + 2])
            written += len(audio)
            progress(written / frames)

    if written != frames:
        raise RuntimeError("AUDIO_LENGTH_MISMATCH:subroformer")
    stats = {}
    for stem in STEMS:
        info = sf.info(directory / f"{stem}.wav")
        if (info.frames, info.channels, info.samplerate, info.subtype) != (frames, 2, OUTPUT_RATE, "FLOAT"):
            raise RuntimeError(f"WRITTEN_STEM_FORMAT_INVALID:{stem}")
        index = MODEL_STEMS.index(stem)
        stats[stem] = dict(peak=float(peak[index]), rms=math.sqrt(energy[index] / (frames * 2)),
                           mean=float(total[index] / (frames * 2)))
    return stats


def publish(stage, files):
    """Restore previous complete results if committing a retry is interrupted."""
    committed = []
    try:
        for stem, destination in files.items():
            target = Path(destination)
            if target.exists() and not target.is_file():
                raise IsADirectoryError(destination)
            previous = stage / f"{stem}.previous"
            existed = target.exists()
            committed.append((target, previous, existed))
            if existed:
                os.replace(target, previous)
            os.replace(stage / f"{stem}.wav", target)
    except BaseException:
        for target, previous, existed in reversed(committed):
            if previous.exists():
                os.replace(previous, target)
            elif not existed:
                target.unlink(missing_ok=True)
        raise


def separate(args, emit):
    import torch

    source_path = Path(args.input).resolve()
    output = Path(args.output).resolve()
    model_root = Path(args.model_root).resolve()
    if not source_path.is_file():
        raise RuntimeError("SOURCE_FILE_MISSING")
    if args.device == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("CUDA_NOT_AVAILABLE")
    if args.device == "mps" and not (hasattr(torch.backends, "mps") and torch.backends.mps.is_available()):
        raise RuntimeError("MPS_NOT_AVAILABLE")
    output.mkdir(parents=True, exist_ok=True)
    files = {stem: str(output / f"{stem}.wav") for stem in STEMS}
    if any(Path(path).resolve() == source_path for path in files.values()):
        raise ValueError("OUTPUT_MATCHES_SOURCE")
    emit("progress", stage="preparing", progress=0., message="正在准备高质量四轨模型")
    with sf.SoundFile(source_path) as source, tempfile.TemporaryDirectory(dir=output, prefix=".subroformer-") as tmp:
        if source.frames <= 0 or source.channels not in (1, 2) or not 0 < source.samplerate <= 768_000:
            raise RuntimeError("AUDIO_SHAPE_INVALID:input")
        frames = (source.frames * OUTPUT_RATE + source.samplerate - 1) // source.samplerate
        started = perf_counter()
        threads = torch.get_num_threads()
        try:
            separator = Separator(model_root, args.device, "buffered")
        except FileNotFoundError as error:
            raise RuntimeError("MODEL_FILE_MISSING:subroformer") from error
        except ValueError as error:
            raise RuntimeError(f"MODEL_VALIDATION_FAILED:{error}") from error
        finally:
            torch.set_num_threads(threads)
        preparation_ms = round((perf_counter() - started) * 1000)

        def progress(fraction):
            emit("progress", stage="separating", progress=.01 + fraction * .96, message="正在生成高质量四轨")

        progress(0)
        stage = Path(tmp)
        stats = write_stems(source, separator, stage, frames, progress)
        emit("progress", stage="postprocessing", progress=.99, message="正在校验四轨文件")
        # Never expose a partial WAV to the caller. A retry can safely replace
        # complete files from a previous attempt in the job's working directory.
        publish(stage, files)
    emit("progress", stage="postprocessing", progress=1., message="高质量四轨分离完成")
    emit("result", files=files, stats=stats, sampleRate=OUTPUT_RATE, channels=2, frames=frames,
         device=args.device, modelRevision=REVISION, reusedModel=False, modelPreparationMs=preparation_ms)
