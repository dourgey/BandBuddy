"""Encode sample-aligned stereo practice stems and their playback waveforms in one pass."""
from concurrent.futures import ThreadPoolExecutor
import json
import math
import os
from pathlib import Path
import tempfile
import time

import numpy as np
import soundfile as sf


SAMPLE_RATE = 44100
BINS = 1800


def base_duration(frames):
    """Use the same nearest-millisecond duration as the base separation job."""
    milliseconds = (frames * 1000 + SAMPLE_RATE // 2) // SAMPLE_RATE
    return ((milliseconds * SAMPLE_RATE + 500) // 1000 if milliseconds else frames), milliseconds


def write_stem(source, directory, name, gain, frames, compression):
    path = directory / (name + '.flac')
    duration_ms = (frames * 1000 + SAMPLE_RATE // 2) // SAMPLE_RATE
    bin_width = max(1, math.ceil(duration_ms * SAMPLE_RATE / (1000 * BINS)))
    groups_per_block = max(1, min(64, 131072 // bin_width))
    minima = np.zeros(BINS, dtype=np.int32)
    maxima = np.zeros(BINS, dtype=np.int32)
    factor = np.float32(2 ** -.5)
    with sf.SoundFile(source) as audio, sf.SoundFile(path, 'w', samplerate=SAMPLE_RATE,
            channels=2, format='FLAC', subtype='PCM_24', compression_level=compression) as encoded:
        if (audio.samplerate, audio.channels, audio.subtype) != (SAMPLE_RATE, 2, 'FLOAT'):
            raise ValueError(f'Unexpected six-stem input format: {name}')
        if abs(len(audio) - frames) > 23:
            raise ValueError(f'Unexpected six-stem input duration: {name}')
        for first_bin in range(0, BINS, groups_per_block):
            remaining = frames - first_bin * bin_width
            if remaining <= 0:
                break
            groups = min(groups_per_block, BINS - first_bin)
            size = remaining if first_bin + groups == BINS else min(remaining, groups * bin_width)
            samples = audio.read(size, dtype='float32', always_2d=True)
            if len(samples) < size:
                samples = np.pad(samples, ((0, size - len(samples)), (0, 0)))
            if not np.isfinite(samples).all():
                raise ValueError(f'Nonfinite samples in {name}')
            # FFmpeg rounds float to signed 32-bit first. A 24-bit FLAC
            # discards the eight least-significant bits of that integer.
            samples *= np.float32(gain)
            np.clip(samples, -1., np.float32(.99999994), out=samples)
            samples *= np.float32(2147483648.)
            np.rint(samples, out=samples)
            pcm = samples.astype(np.int32)
            pcm &= np.int32(-256)
            encoded.write(pcm)
            wave = pcm.astype(np.float32) * np.float32(2 ** -31)
            mono = wave[:, 0] * factor + wave[:, 1] * factor
            starts = np.arange(0, min(size, groups * bin_width), bin_width)
            low = np.minimum(1., np.minimum.reduceat(mono, starts)).astype(np.float64)
            high = np.maximum(-1., np.maximum.reduceat(mono, starts)).astype(np.float64)
            end_bin = first_bin + len(starts)
            # Match the display worker's empty-bin convention and Math.round.
            minima[first_bin:end_bin] = np.where(high == -1., 0, np.floor(low * 32767. + .5))
            maxima[first_bin:end_bin] = np.where(high == -1., 0, np.floor(high * 32767. + .5))
    info = sf.info(path)
    if (info.frames, info.channels, info.samplerate, info.subtype) != (frames, 2, SAMPLE_RATE, 'PCM_24'):
        raise IOError(f'Incomplete practice file: {name}')
    peaks = dict(version=1, sampleRate=SAMPLE_RATE, min=minima.tolist(), max=maxima.tolist())
    (directory / (name + '.peaks.json')).write_text(json.dumps(peaks, separators=(',', ':')), encoding='utf-8')


def encode(files, output, gain, frames, *, workers=None, compression=.5):
    if not math.isfinite(gain) or not 0 < gain <= 1 or not isinstance(frames, int) or frames <= 0:
        raise ValueError('Invalid practice encoding gain or duration')
    if set(files) != {'vocals', 'drums', 'bass', 'guitar', 'piano', 'other'}:
        raise ValueError('Expected the six base practice stems')
    if workers is None:
        workers = min(4, os.cpu_count() or 1)
    output = Path(output)
    if output.exists():
        raise FileExistsError(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as temporary:
        stage = Path(temporary) / 'audio'
        stage.mkdir()
        with ThreadPoolExecutor(max_workers=workers) as pool:
            pending = [pool.submit(write_stem, path, stage, name, gain, frames, compression) for name, path in files.items()]
            for operation in pending:
                operation.result()
        stage.rename(output)


def prepare_base(files, statistics, output, frames):
    peak = max(stats['peak'] for stats in statistics.values())
    if not all(math.isfinite(stats['peak']) and stats['peak'] >= 0 for stats in statistics.values()):
        raise ValueError('Invalid practice stem peak')
    gain = min(1., .999 / max(peak, 1e-15))
    stored_frames, milliseconds = base_duration(frames)
    start = time.perf_counter()
    encode(files, output, gain, stored_frames)
    return dict(version=1, frames=stored_frames, durationMs=milliseconds, gain=gain,
                folder=Path(output).name, seconds=time.perf_counter()-start)
