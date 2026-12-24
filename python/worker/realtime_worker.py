"""Realtime four/six-stem worker. Native audio owns callbacks and bounded PCM rings."""
from __future__ import annotations

import argparse
from contextlib import closing, nullcontext
import ctypes as ct
import json
import math
import os
import queue
import subprocess
import sys
import threading
import time

# BLAS work on the realtime I/O path is single-threaded. PyTorch controls
# model inference parallelism independently.
os.environ["OPENBLAS_NUM_THREADS"] = "1"

import numpy as np

import realtime_demucs as demucs
from realtime_model import RATE, STEMS, PROFILES, Separator
from realtime_sprime import LIMITS as STREAM_LIMITS, StreamingSeparator

_output_lock = threading.Lock()
TEST_SECONDS = 10
RENDER_TOLERANCE_SECONDS = .15


def emit(kind, **data):
    line = json.dumps({"type": kind, **data}, ensure_ascii=False, allow_nan=False)
    with _output_lock:
        print(line, flush=True)


def report_levels(native, stopped):
    # The render callback accumulates peaks while a model hop can take hundreds
    # of milliseconds. Drain them on an independent clock, never on the callback.
    while not stopped.wait(.05):
        emit("levels", levels=native.levels())


class FrameQueue:
    """Fixed storage for contiguous model input and timestamp history."""
    def __init__(self, capacity, dtype, *shape):
        self.buffer = np.empty((capacity, *shape), dtype=dtype)
        self.begin = self.end = 0

    def __len__(self):
        return self.end - self.begin

    def __getitem__(self, index):
        return self.buffer[self.begin:self.end][index]

    def append(self, block):
        n = len(block)
        if len(self) + n > len(self.buffer):
            return False
        if self.end + n > len(self.buffer):
            size = len(self)
            self.buffer[:size] = self.buffer[self.begin:self.end]
            self.begin, self.end = 0, size
        self.buffer[self.end:self.end + n] = block
        self.end += n
        return True

    def consume(self, n):
        if not 0 <= n <= len(self):
            raise ValueError("invalid frame count")
        self.begin += n
        if self.begin == self.end:
            self.begin = self.end = 0


class StreamingStemResampler:
    """Publish complete 160:147 groups on the model clock at 44.1 kHz."""
    def __init__(self):
        self.buffer = np.empty((0, 8), np.float32)
        self.history = 0

    def resample_chunk(self, block):
        import soxr
        data = np.concatenate((self.buffer, block))
        # Overlap the LQ filter on both sides of a boundary. Its valid
        # output advances by 147 frames per 160 inputs, without varying
        # internal FFT block sizes changing the depth of the playback ring.
        groups = (len(data) - 64) // 160
        if groups <= self.history:
            self.buffer = data
            return self.buffer[:0]
        audio = soxr.resample(data, RATE, 44100, quality="LQ")
        result = audio[self.history * 147:groups * 147]
        self.buffer = data[(groups - 1) * 160:].copy()
        self.history = 1
        return result


class Native:
    stems = STEMS

    def __init__(self, path, *, model="base", capture=True):
        self.stems = demucs.STEMS if model == "demucs" else STEMS
        self.lib = ct.CDLL(str(path))
        for name in ("bb_devices", "bb_open", "bb_stats"):
            getattr(self.lib, name).restype = ct.c_char_p
        self.lib.bb_open.argtypes = [ct.c_char_p]
        self.lib.bb_read.argtypes = [ct.POINTER(ct.c_float), ct.POINTER(ct.c_double), ct.c_uint]
        self.lib.bb_read.restype = ct.c_uint
        if not hasattr(self.lib, "bb_mix_tracks") or self.lib.bb_mix_tracks() != len(demucs.STEMS):
            raise RuntimeError("实时调音组件版本不匹配，请更新原生音频组件")
        self.lib.bb_write_mix.argtypes = [ct.POINTER(ct.c_float), ct.POINTER(ct.c_float),
                                          ct.POINTER(ct.c_double), ct.c_uint, ct.c_uint]
        self.lib.bb_write_mix.restype = ct.c_uint
        for name in ("bb_close", "bb_mix_levels", "bb_set_mix"):
            getattr(self.lib, name).restype = None
        self.lib.bb_mix_levels.argtypes = [ct.POINTER(ct.c_float)]
        self.lib.bb_set_mix.argtypes = [ct.POINTER(ct.c_float), ct.c_float, ct.c_int]
        if not capture:
            return
        self.samples = np.empty((8192, 2), np.float32)
        self.times = np.empty(8192, np.float64)
        self.sample_ptr = self.samples.ctypes.data_as(ct.POINTER(ct.c_float))
        self.time_ptr = self.times.ctypes.data_as(ct.POINTER(ct.c_double))
        self.padded = np.zeros((0, 12), np.float32)

    def command(self, name, config=None):
        method = getattr(self.lib, name)
        value = method(json.dumps(config).encode()) if config is not None else method()
        result = json.loads(value)
        if isinstance(result, dict) and result.get("error"):
            error = result["error"]
            if error == "DEVICE_FORMAT_MUST_MATCH_RATE_FLOAT32":
                error = "设备格式不匹配，请在音频 MIDI 设置中将来源和输出设为相同的 44.1 或 48 kHz 立体声"
            elif error.startswith("COREAUDIO_ERROR_"):
                error = "无法打开 Core Audio 设备，请检查系统音频录制权限和设备连接（" + error + "）"
            elif error.startswith("WASAPI_ERROR_"):
                error = "无法访问所选音频设备，请检查连接、采样率以及是否被独占占用（" + error + "）"
            raise RuntimeError(error)
        return result

    def read(self):
        n = self.lib.bb_read(self.sample_ptr, self.time_ptr, len(self.samples))
        # Views are consumed before the next read on this thread.
        return self.samples[:n], self.times[:n]

    def write(self, samples, original, times, count):
        samples = np.ascontiguousarray(samples, dtype=np.float32)
        original = np.ascontiguousarray(original, dtype=np.float32)
        times = np.ascontiguousarray(times, dtype=np.float64)
        n = len(samples)
        if samples.shape != (n, 2 * len(self.stems)) or original.shape != (n, 2) or times.shape != (n,) or count <= 0:
            raise ValueError("分轨、原声与时间戳长度不匹配")
        if samples.shape[1] == 8:
            # The native mixer has six fixed slots. Four-stem models keep the
            # remaining slots silent, without resampling two extra tracks.
            if len(self.padded) < n:
                self.padded = np.zeros((n, 12), np.float32)
            self.padded[:n, :8] = samples
            samples = self.padded[:n]
        # Short writes are already counted by the native ring. Discard only
        # the unwritten tail and keep the next block on the capture timeline.
        return self.lib.bb_write_mix(samples.ctypes.data_as(ct.POINTER(ct.c_float)),
                                        original.ctypes.data_as(ct.POINTER(ct.c_float)),
                                        times.ctypes.data_as(ct.POINTER(ct.c_double)), n, count)

    def mix(self, channels, master=None, original=False):
        solo = any(channels[name]["solo"] for name in self.stems)
        targets = []
        for name in self.stems:
            c = channels[name]
            gain = 0 if c["mute"] or (solo and not c["solo"]) else 10**(c["gain"]/20)
            targets.extend([gain*(1-max(0,c["pan"])), gain*(1+min(0,c["pan"])),
                            *(10**(c[key]/20) for key in ("low","mid","high"))])
        master = master or {}
        volume = 0.0 if master.get("mute") else 10**(master.get("gain", 0)/20)
        self.lib.bb_set_mix((ct.c_float*30)(*targets), volume, int(original))

    def levels(self):
        levels = (ct.c_float*9)()
        self.lib.bb_mix_levels(levels)
        return {**dict(zip(self.stems, levels)), "left": levels[6], "right": levels[7],
                "reductionDb": -20 * math.log10(max(1e-6, 1 - levels[8]))}

    def close(self):
        self.lib.bb_close()


class DriftController:
    def __init__(self, rate):
        self.target = rate * .04
        self.remainder = 0.0

    def adjustment(self, queued, frames):
        # Observe the queue after inference, just before publishing a hop.
        # A bounded 2000 ppm correction follows independent device clocks;
        # it is too small to conceal missed inference deadlines.
        limit = frames * .002
        # Keep steady-state error below 30% of the reserve at 1000 ppm,
        # even for longer output blocks with a short reserve.
        response = max(.01, frames / (300 * self.target))
        self.remainder += max(-limit, min(limit, (queued - self.target) * response))
        adjustment = -int(self.remainder)
        self.remainder += adjustment
        return adjustment


def probe_signal(rate):
    n = (np.arange(rate, dtype=np.uint64) * 44100 // rate).astype(np.uint32)
    x = n * np.uint32(747796405) + np.uint32(2891336453)
    x = ((x >> ((x >> 28) + 4)) ^ x) * np.uint32(277803737)
    x = (x >> 22) ^ x
    return ((x.astype(np.float64) / 4294967295 - .5) * .035).astype(np.float32)


def verify_probe(audio, rate):
    ref = np.tile(probe_signal(rate), 2)
    sample = audio[:rate // 4].mean(axis=1)
    power = float(np.dot(sample, sample))
    if power < 1e-8:
        return 0.0
    length = 1 << (len(ref) + len(sample) - 2).bit_length()
    convolution = np.fft.irfft(np.fft.rfft(ref, length) * np.fft.rfft(sample[::-1], length), length)
    dots = convolution[len(sample)-1:len(ref)]
    energy = np.r_[0., np.cumsum(ref.astype(float)**2)]
    denom = np.sqrt((energy[len(sample):] - energy[:-len(sample)]) * power)
    return float(np.max(dots / np.maximum(denom, 1e-12)))


def processing_limits(profile, model):
    if model == "sprime-v2":
        return STREAM_LIMITS[profile]
    if model == "demucs":
        return demucs.PROFILES[profile][1::2]
    if model != "base":
        raise ValueError("未知实时分轨模型")
    if profile not in PROFILES:
        raise ValueError("该性能档位不支持 Base 模型")
    return PROFILES[profile][1::2]


def evaluate(stats, baseline, durations, profile, verified, model="base"):
    hop, limit = processing_limits(profile, model)
    p99 = float(np.percentile(durations, 99)) if durations else 0.0
    maximum = float(max(durations, default=0.0))
    counts = {k: max(0, stats.get(k, 0) - baseline.get(k, 0)) for k in ("inputDrops", "underruns", "overflows", "clockErrors", "lateFrames")}
    if "deviceUnderruns" in stats:
        counts["deviceUnderruns"] = max(0, stats["deviceUnderruns"] - baseline.get("deviceUnderruns", 0))
    latency = stats.get("maxLatencyMs", 0)
    passed = verified and bool(durations) and not any(counts.values()) and p99 <= hop * .8 and maximum <= hop and 0 < latency <= limit
    return {"passed": bool(passed), "p99Ms": p99, "maxMs": maximum, "latencyMs": latency,
            "currentLatencyMs": max(0, stats.get("latencyMs", 0)), "signalVerified": bool(verified), **counts}


def open_audio(native, config, commands, test=False):
    # Serialize open/close with control writes. The stdin reader can update
    # native DSP while the inference thread is busy producing the next hop.
    lock = getattr(commands, "controls_lock", threading.RLock())
    with lock:
        native.command("bb_open", {**config, "test": test, "excludePids": config.get("excludePids", []) + [os.getpid()]})
        native.mix(**getattr(commands, "mix", {"channels": config["channels"], "master": config.get("master")}))
        commands.opened = True
    return lock


def monitor_source(native, config, commands):
    """Route the device stream to the master without a model or test tone."""
    rate = config["rate"]
    drift = DriftController(rate)
    silence = np.zeros((len(native.samples), 12 if config.get("model") == "demucs" else 8), np.float32)
    lock = open_audio(native, {**config, "profile": "smooth"}, commands)
    try:
        last_signal = last_report = last_meter = 0
        last_input = time.monotonic()
        while commands.empty():
            data, times = native.read()
            now = time.monotonic()
            if len(data):
                last_input = now
                if np.max(np.abs(data)) > 1e-4:
                    last_signal = now
                stats = native.command("bb_stats")
                adjustment = drift.adjustment(stats["outputFrames"], len(data)) if stats["rendered"] > rate else 0
                native.write(silence[:len(data)], data, times, len(data) + adjustment)
            else:
                time.sleep(.002)
            if now - last_report >= .5:
                stats = native.command("bb_stats")
                if now - last_input > 5:
                    emit("phase", phase="monitoring", message="正在等待来源设备恢复音频")
                elif stats["rendered"]:
                    message = "正在试听原声，已检测到来源信号" if last_signal and now - last_signal < 2 else "来源暂无信号，请播放音乐并检查播放器输出设备"
                    emit("phase", phase="monitoring", message=message)
                last_report = now
            if now - last_meter >= .05:
                emit("levels", levels=native.levels())
                last_meter = now
    finally:
        with lock:
            commands.opened = False
            native.close()


def run(args, native, config, commands):
    profile = config["profile"]
    model = config.get("model", "base")
    processing_limits(profile, model)
    if model == "sprime-v2":
        engine = closing(StreamingSeparator(args.model_root, args.device, profile, args.native))
    elif model == "demucs":
        engine = nullcontext(demucs.DemucsSeparator(args.model_root, args.device, profile))
    else:
        engine = nullcontext(Separator(args.model_root, args.device, profile))
    with engine as separator:
        run_stream(args, native, config, commands, separator, model)


def streaming_reserve(profile, device, full_steps):
    """Jitter allowance in seconds, separate from the model's fixed lookahead."""
    # Balanced uses the same model step as low latency, with enough queued
    # audio to cover an extra 80 ms hop when the GPU is busy.
    reserve = {"lowLatency": .020, "balanced": .085, "smooth": .070, "buffered": .240}[profile]
    if profile == "smooth" and device == "vulkan" and full_steps:
        # Back-to-back warmup hides GPU contention between live hops. Use the
        # typical full step to budget 140 ms for compute plus queueing, leaving
        # ~93 ms of the 500 ms limit for device I/O after 267 ms of model delay.
        # Never spend more than one extra 40 ms token on scheduling jitter.
        reserve = min(.110, max(reserve, .140 - float(np.median(full_steps))))
    return reserve


def run_stream(args, native, config, commands, separator, model):
    import soxr
    profile = config["profile"]
    emit("phase", phase="warming", message="正在预热模型（至少 5 秒）")
    full_steps = []
    first_count = 0
    start = time.monotonic()
    if model == "demucs" and args.device == "cuda":
        separator.prepare_cuda()
    while time.monotonic() - start < 5 or (model == "demucs" and not first_count):
        while not commands.empty():
            command = commands.get()
            if command["op"] == "stop":
                return
        silence = np.zeros((separator.hop, 2), np.float32)
        before = time.perf_counter()
        block = separator.step(silence)
        if model == "sprime-v2" and len(block) == separator.hop:
            full_steps.append(time.perf_counter() - before)
        if not first_count:
            first_count = len(block)
    if model == "sprime-v2":
        if not first_count:
            raise RuntimeError("S′ v2 预热期间没有输出，请更换档位或计算后端")
        # A short first block must last until the next full production hop.
        # Measure the shortfall before resetting the filters and K/V history.
        reserve = streaming_reserve(profile, args.device, full_steps)
        config = {**config, "startupReserveSeconds": reserve + (separator.hop - first_count) / RATE}
    else:
        reserve = .24 if profile == "buffered" else .04
    rate = config["rate"]
    lock = open_audio(native, config, commands, args.test)
    probe_process = None
    stop_levels = threading.Event()
    meter_thread = None
    try:
        if args.test and config["source"] == "system-tap":
            probe_config = {**config, "probeOnly": True, "source": "probe"}
            probe_process = subprocess.Popen([sys.executable, __file__, "--native", args.native, "--probe", "--config", json.dumps(probe_config)], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL)
        model_rate = demucs.RATE if model == "demucs" else RATE
        width = 12 if model == "demucs" else 8
        pcm = FrameQueue(model_rate * 2, np.float32, 2)
        input_times = FrameQueue(rate * 4, np.float64)
        original = FrameQueue(rate * 4, np.float32, 2)
        drift = DriftController(rate)
        drift.target = rate * reserve
        skipped_frames = 0

        def reset_stream():
            # A discontinuity affects both clocks. Drop the stale context and
            # reset both filters together so dry audio never lags the stems.
            pcm.consume(len(pcm))
            input_times.consume(len(input_times))
            original.consume(len(original))
            drift.remainder = 0.0
            if model == "sprime-v2":
                separator.reset()
            else:
                separator.window.fill(0)
                separator.previous = None
            down = soxr.ResampleStream(rate, model_rate, 2, quality="LQ")
            up = (StreamingStemResampler() if model == "sprime-v2" and rate == 44100
                  else soxr.ResampleStream(model_rate, rate, width, quality="LQ"))
            # Match the 44.1 -> 48 kHz fractional filter delay on both paths.
            trim = RATE // 1000 if model == "sprime-v2" and rate != RATE else 0
            if trim:
                pcm.append(np.zeros((trim, 2), np.float32))
            return down, up, trim, model == "sprime-v2"

        down, up, trim, primed = reset_stream()
        raw_probe = np.empty((0, 2), np.float32)
        next_probe_check = 0.0
        verified = not args.test
        durations = []
        input_processing_ms = 0.0
        startup_times = []
        baseline = None
        steady_start = None
        last_report = 0
        audio_start = time.monotonic()
        next_startup_report = audio_start
        last_input = audio_start
        emit("phase", phase="testing" if args.test else "starting",
             message="正在校验测试音，听到轻微沙沙声属于正常现象" if args.test else "正在检查音频链路")
        while True:
            while not commands.empty():
                command = commands.get()
                if command["op"] == "stop":
                    return
            now = time.monotonic()
            stats = native.command("bb_stats")
            if skipped_frames:
                stats = {**stats, "inputDrops": stats["inputDrops"] + skipped_frames}
            data, times = native.read()
            if args.test and not len(data) and now - last_input > 5:
                raise RuntimeError("未收到音频，请检查来源路由、采集权限和设备状态")
            if len(data):
                input_start_time = time.perf_counter()
                last_input = now
                # Keep the newest capture block on a genuinely overloaded
                # machine. Never let a slow model accumulate unbounded latency.
                if not args.test and len(pcm) > max(separator.hop * 2, model_rate // 2) and primed:
                    skipped_frames += len(input_times)
                    down, up, trim, primed = reset_stream()
                captured = input_times.append(times) and original.append(data)
                if args.test and not verified:
                    raw_probe = np.concatenate((raw_probe, data))[-rate:]
                    if len(raw_probe) >= rate // 2 and now >= next_probe_check:
                        next_probe_check = now + .25
                        verified = verify_probe(raw_probe, rate) >= .75
                    if now - audio_start >= 10 and not verified:
                        emit("result", result=evaluate(stats, {}, startup_times, profile, False, model),
                             reason="未识别到测试音，请暂停其他播放并检查音频来源")
                        return
                samples_ok = pcm.append(down.resample_chunk(data))
                input_processing_ms += (time.perf_counter() - input_start_time) * 1000
                if not samples_ok or not captured:
                    # Preserve the measurements that were possible, even when a
                    # slow backend cannot finish the full qualification interval.
                    measured = evaluate(stats, baseline or {}, durations or startup_times, profile, verified, model)
                    measured["passed"] = False
                    emit("metrics", progress=1, metrics=measured)
                    if args.test:
                        emit("result", result=measured, reason="推理速度不足，输入缓冲已达到上限")
                        return
                    skipped_frames += max(len(input_times), len(data))
                    down, up, trim, primed = reset_stream()
                    continue
            if not primed and len(pcm) >= separator.future:
                separator.window[-separator.future:] = pcm[:separator.future]
                pcm.consume(separator.future)
                primed = True
            if primed and len(pcm) >= separator.hop:
                before = time.perf_counter()
                stems = separator.step(pcm[:separator.hop])
                if trim and len(stems):
                    skipped = min(trim, len(stems))
                    stems = stems[skipped:]
                    trim -= skipped
                # A streaming filter can consume input before producing its first
                # sample. Keep the original and timestamp queues at frame zero.
                out = up.resample_chunk(stems) if len(stems) else stems
                source_count = len(out)
                pcm.consume(separator.hop)
                # Measure after inference so compute time is not mistaken for
                # device drift and the configured jitter reserve remains intact.
                adjustment = 0
                if steady_start and source_count > 2:
                    depth = native.command("bb_stats").get("outputFrames", 0)
                    adjustment = drift.adjustment(depth, source_count)
                if source_count:
                    # Drain at the device rate, including any resampler buffering.
                    # Both paths advance by the uncorrected input frame count.
                    if source_count > len(input_times):
                        if args.test:
                            raise RuntimeError("采集与输出时间戳失去对应关系")
                        skipped_frames += source_count
                        down, up, trim, primed = reset_stream()
                        continue
                    native.write(out, original[:source_count], input_times[:source_count], source_count + adjustment)
                    original.consume(source_count)
                    input_times.consume(source_count)
                duration = (time.perf_counter() - before) * 1000 + input_processing_ms
                input_processing_ms = 0.0
                if baseline is None:
                    startup_times.append(duration)
                else:
                    durations.append(duration)
                    if len(durations) > 2000:
                        durations = durations[-2000:]
            else:
                time.sleep(.002)
            if baseline is None and verified and (stats.get("rendered", 0) > rate * 2
                                                     or (not args.test and now - audio_start > 30)):
                baseline = stats if args.test else {}
                steady_start = now
                emit("phase", phase="testing" if args.test else "running", message="正在测试完整链路" if args.test else "实时分轨运行中")
                native.levels()  # Discard peaks accumulated during startup.
                meter_thread = threading.Thread(target=report_levels, args=(native, stop_levels), daemon=True)
                meter_thread.start()
            if baseline is None:
                if args.test and now - audio_start > 30:
                    measured = evaluate(stats, {}, startup_times, profile, verified, model)
                    measured["passed"] = False
                    emit("result", result=measured, reason="音频链路未能进入稳定播放状态")
                    return
                # Report progress to the watchdog without starting the test countdown.
                if now >= next_startup_report:
                    emit("heartbeat")
                    next_startup_report = now + .5
            if baseline is not None:
                # Device/processor errors still surface via bb_stats or step().
                # Counters describe quality; none is a command to end playback.
                elapsed = now - steady_start
                if now - last_report >= .5:
                    emit("metrics", progress=min(1, elapsed / TEST_SECONDS) if args.test else 1,
                         metrics=evaluate(stats, baseline, durations, profile, verified, model))
                    last_report = now
                if args.test and elapsed >= TEST_SECONDS:
                    # Match the monotonic test interval to the hardware output
                    # cursor to within one device callback and clock drift.
                    rendered_seconds = (stats["rendered"] - baseline["rendered"]) / rate
                    result = evaluate(stats, baseline, durations, profile, verified, model)
                    if rendered_seconds < TEST_SECONDS - RENDER_TOLERANCE_SECONDS:
                        result["passed"] = False
                        if not (result["underruns"] or result["lateFrames"]):
                            emit("result", result=result, reason="有效输出未覆盖完整的测试时长")
                            return
                    emit("result", result=result)
                    return
    finally:
        if meter_thread is not None:
            stop_levels.set()
            meter_thread.join()
        if probe_process:
            probe_process.stdin.close()
            try:
                probe_process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                probe_process.kill()
                probe_process.wait()
        with lock:
            commands.opened = False
            native.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--native", required=True)
    parser.add_argument("--model-root")
    parser.add_argument("--device", choices=("cuda", "mps", "cpu", "vulkan", "metal"), default="cpu")
    parser.add_argument("--config")
    parser.add_argument("--devices", action="store_true")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--test", action="store_true")
    mode.add_argument("--probe", action="store_true")
    mode.add_argument("--monitor", action="store_true")
    args = parser.parse_args()
    config = {} if args.devices else json.loads(args.config)
    if not args.devices and not args.probe and not args.monitor and config.get("model") != "sprime-v2":
        # Load SciPy before WASAPI and the blocking stdin reader. Some Windows
        # BLAS builds initialize threading from their DLL entry point.
        import scipy.signal
    native = Native(args.native, model=config.get("model"), capture=not (args.devices or args.probe))
    if args.devices:
        emit("devices", devices=native.command("bb_devices"))
        return
    if args.probe:
        native.command("bb_open", config)
        finished = threading.Event()
        def watch_parent():
            sys.stdin.readline()
            finished.set()
        threading.Thread(target=watch_parent, daemon=True).start()
        try:
            while not finished.is_set():
                native.command("bb_stats")
                time.sleep(.1)
        finally:
            native.close()
        return
    commands = queue.Queue(maxsize=32)
    commands.controls_lock = threading.RLock()
    commands.mix = {"channels": config["channels"], "master": config.get("master"), "original": args.monitor}
    commands.opened = False
    def read_commands():
        try:
            for line in sys.stdin:
                value = json.loads(line)
                if value.get("op") == "mix":
                    with commands.controls_lock:
                        commands.mix = {"channels": value["channels"], "master": value.get("master"),
                                        "original": args.monitor or value.get("original", False)}
                        if commands.opened:
                            native.mix(**commands.mix)
                    continue
                if value.get("op") == "stop":
                    return
        finally:
            commands.put({"op": "stop"})
    threading.Thread(target=read_commands, daemon=True).start()
    try:
        if args.monitor:
            monitor_source(native, config, commands)
        else:
            run(args, native, config, commands)
    finally:
        native.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        emit("error", error=str(error))
        sys.exit(1)
