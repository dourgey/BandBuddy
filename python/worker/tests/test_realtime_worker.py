import sys
from contextlib import nullcontext
import tempfile
import unittest
from unittest.mock import Mock, patch
from types import SimpleNamespace
import queue
from pathlib import Path
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from realtime_demucs import DemucsSeparator
from realtime_worker import FrameQueue, evaluate, probe_signal, verify_probe, STEMS, Separator, DriftController, report_levels, monitor_source, run
from realtime_sprime import FILENAME, StreamingSeparator
from realtime_worker import StreamingStemResampler, streaming_reserve


class RealtimeWorkerTests(unittest.TestCase):
    def test_vulkan_smooth_reserve_uses_full_step_budget_without_extending_other_modes(self):
        def reserve(steps, profile="smooth", device="vulkan"):
            return streaming_reserve(profile, device, steps)

        self.assertAlmostEqual(reserve([.027] * 10), .110)
        self.assertAlmostEqual(reserve([.04, .04, .24]), .100)
        self.assertAlmostEqual(reserve([.080] * 10), .070)
        self.assertAlmostEqual(reserve([]), .070)
        self.assertAlmostEqual(reserve([.025], device="metal"), .070)
        self.assertAlmostEqual(reserve([.025], device="cpu"), .070)
        self.assertAlmostEqual(reserve([.025], profile="lowLatency"), .020)
        self.assertAlmostEqual(reserve([.025], profile="balanced"), .085)
        self.assertAlmostEqual(reserve([.025], profile="buffered"), .240)

    def _run_with_device_clock(self, *, lag=0, late_frames=0, silence=False, playback=False, never_steady=False,
                               underruns=0, overload=False):
        # One snapshot per half second. The render cursor reaches steady state
        # after 2 s, independently of model warmup and source verification.
        rate, hop = 48000, 7680
        native, model = Mock(), Mock(hop=hop)
        model.step.return_value = np.zeros((hop, 8), np.float32)
        commands = queue.Queue()
        signal = np.zeros(rate, np.float32) if silence else probe_signal(rate)
        data = np.tile(np.column_stack((signal, signal)), (10 if never_steady else 4, 1))
        clock = [0, 1, 6, 7] + [7 + i / 2 for i in range(62 if never_steady else 25)]

        def read():
            index = native.read.call_count - 1
            if playback and index == 24:
                commands.put({"op": "stop"})
            offset = index * hop
            return data[offset:offset + hop], (np.arange(hop) + offset) / rate

        def stats(*args):
            index = native.read.call_count
            rendered = 0 if never_steady else (index + 1) * rate // 2 - (lag if index >= 24 else 0)
            # Alternate device and producer underruns after startup, then recover.
            gaps = min(underruns, max(0, index - 5))
            return dict(rendered=rendered, outputFrames=3200, underruns=gaps + int(index >= 24 and late_frames > 0),
                        deviceUnderruns=gaps // 2, lateFrames=late_frames if index >= 24 else 0, overflows=int(overload and index > 5), inputDrops=int(overload and index > 5),
                        clockErrors=int(overload and index > 5), latencyMs=600 if playback else 300, maxLatencyMs=600 if playback else 300)

        native.read.side_effect = read
        native.command.side_effect = stats
        args = SimpleNamespace(model_root="weights", device="vulkan", native="audio.dll", test=not playback)
        config = dict(model="sprime-v2", profile="smooth", channels={}, rate=rate, source="virtual", output="speakers")
        with patch("realtime_worker.StreamingSeparator", return_value=model), patch("realtime_worker.emit") as emit, \
             patch("realtime_worker.time.monotonic", side_effect=clock), patch("realtime_worker.threading.Thread"):
            run(args, native, config, commands)
        result = [call.kwargs for call in emit.call_args_list if call.args[0] == "result"]
        progress = [call.kwargs["progress"] for call in emit.call_args_list if call.args[0] == "metrics"]
        return result, progress

    def test_ten_seconds_after_source_check_with_render_cursor_validation(self):
        result, progress = self._run_with_device_clock()
        np.testing.assert_allclose(progress, np.linspace(0, 1, 21))
        self.assertTrue(result[0]["result"]["passed"])
        result, _ = self._run_with_device_clock(lag=9600)
        self.assertFalse(result[0]["result"]["passed"])
        self.assertIn("有效输出", result[0]["reason"])
        result, _ = self._run_with_device_clock(lag=9600, late_frames=9600)
        self.assertFalse(result[0]["result"]["passed"])
        self.assertEqual(result[0]["result"]["lateFrames"], 9600)
        self.assertEqual(result[0]["result"]["deviceUnderruns"], 0)
        self.assertNotIn("reason", result[0])

    def test_unstable_startup_returns_available_metrics_without_starting_countdown(self):
        result, progress = self._run_with_device_clock(never_steady=True, late_frames=8000)
        self.assertEqual(progress, [])
        self.assertEqual(len(result), 1)
        self.assertFalse(result[0]["result"]["passed"])
        self.assertTrue(result[0]["result"]["signalVerified"])
        self.assertGreater(result[0]["result"]["p99Ms"], 0)
        self.assertEqual(result[0]["result"]["lateFrames"], 8000)
        self.assertIn("未能进入稳定播放", result[0]["reason"])

    def test_unverified_probe_returns_negative_recommendation_without_measuring(self):
        result, progress = self._run_with_device_clock(silence=True)
        self.assertFalse(result[0]["result"]["passed"])
        self.assertFalse(result[0]["result"]["signalVerified"])
        self.assertIn("未识别到测试音", result[0]["reason"])
        self.assertEqual(progress, [])

    def test_direct_playback_tolerates_high_latency_and_needs_no_probe(self):
        result, progress = self._run_with_device_clock(silence=True, playback=True)
        self.assertEqual(result, [])
        self.assertEqual(len(progress), 21)

    def test_repeated_output_underruns_allow_playback_but_fail_qualification(self):
        result, progress = self._run_with_device_clock(playback=True, underruns=12)
        self.assertEqual(result, [])
        self.assertEqual(len(progress), 21)  # Playback continues to the explicit stop.
        result, _ = self._run_with_device_clock(underruns=12)
        metrics = result[0]["result"]
        self.assertFalse(metrics["passed"])
        self.assertEqual(metrics["underruns"], 12)
        self.assertEqual(metrics["deviceUnderruns"], 6)

    def test_sprime_44100_blocks_follow_the_model_clock_without_seams(self):
        import soxr
        data = np.random.default_rng(4).normal(0, .1, (48000 * 3, 8)).astype(np.float32)
        reference = soxr.resample(data, 48000, 44100, quality="LQ")
        for hop in (3840, 7680, 11520):
            converter = StreamingStemResampler()
            start = hop - 5124 % hop - 48
            blocks = [converter.resample_chunk(data[:start])]
            for offset in range(start, len(data) - hop, hop):
                block = converter.resample_chunk(data[offset:offset + hop])
                self.assertEqual(len(block), hop * 147 // 160)
                self.assertLess(len(converter.buffer), 400)
                blocks.append(block)
            output = np.concatenate(blocks)
            np.testing.assert_allclose(output, reference[:len(output)], atol=1e-6)

    def test_sprime_validates_weights_before_loading_native_code(self):
        with tempfile.TemporaryDirectory() as folder, patch("realtime_sprime.ct.CDLL") as load:
            with self.assertRaises(FileNotFoundError):
                StreamingSeparator(folder, "cpu", "smooth", "audio.dll")
            folder = Path(folder)
            (folder / "subroformer").mkdir()
            (folder / "subroformer" / FILENAME).write_bytes(b"not a checkpoint")
            with self.assertRaisesRegex(ValueError, "校验失败"):
                StreamingSeparator(folder, "cpu", "smooth", "audio.dll")
            load.assert_not_called()

    def test_sprime_startup_preserves_the_first_dry_frame_and_clears_warmup(self):
        commands = queue.Queue()
        native, model = Mock(), Mock(hop=3840)
        # One empty and one short block in both warmup and live processing.
        empty = np.empty((0, 8), np.float32)
        first = np.ones((2556, 8), np.float32)
        model.step.side_effect = [empty, first, empty, first]
        source = np.random.default_rng(7).normal(0, .01, (7680, 2)).astype(np.float32)
        times = np.arange(7680) / 48000
        native.read.side_effect = [(source[:3840], times[:3840]), (source[3840:], times[3840:])]
        native.command.return_value = dict(rendered=0)
        native.write.side_effect = lambda *args: commands.put({"op": "stop"})
        args = SimpleNamespace(model_root="weights", device="vulkan", native="audio.dll", test=False)
        config = dict(profile="lowLatency", channels={}, rate=48000, source="virtual", output="speakers",
                      model="sprime-v2")
        with patch("realtime_worker.StreamingSeparator", return_value=model) as factory, \
             patch("realtime_worker.Separator") as base, patch("realtime_worker.emit"), \
             patch("realtime_worker.time.monotonic", side_effect=[0, 1, 2, 6, 7, 8, 9]):
            run(args, native, config, commands)
        base.assert_not_called()
        factory.assert_called_once_with("weights", "vulkan", "lowLatency", "audio.dll")
        model.reset.assert_called_once()
        model.close.assert_called_once()
        native.close.assert_called_once()
        startup = native.command.call_args_list[0].args[1]["startupReserveSeconds"]
        self.assertAlmostEqual(startup, .020 + (3840 - 2556) / 48000)
        native.write.assert_called_once()
        stems, original, timestamps, size = native.write.call_args.args
        self.assertEqual(size, 2556)
        np.testing.assert_array_equal(stems, first)
        np.testing.assert_array_equal(original, source[:size])
        np.testing.assert_array_equal(timestamps, times[:size])

    def test_sprime_deadlines_are_for_the_actual_inference_step(self):
        with self.assertRaisesRegex(ValueError, "Base"):
            evaluate({}, {}, [1], "balanced", True, "base")
        for profile, hop, delay in (("lowLatency", 80, 300), ("balanced", 80, 400), ("smooth", 160, 500), ("buffered", 240, 850)):
            def passes(durations, latency=delay):
                return evaluate(dict(maxLatencyMs=latency), {}, durations, profile, True, "sprime-v2")["passed"]
            self.assertTrue(passes([hop * .8] * 200 + [hop]))
            self.assertFalse(passes([hop * .81]))
            self.assertFalse(passes([hop * .7] * 200 + [hop + 1]))
            self.assertFalse(passes([1], delay + 1))

    def test_route_preview_keeps_device_samples_and_reports_input_even_with_master_muted(self):
        from unittest.mock import Mock
        for rate, underruns in ((44100, 0), (48000, 12)):
            native = Mock()
            native.samples = np.zeros((480, 2), np.float32)
            source = native.samples.copy()
            source[14, 1] = .25
            stamps = np.arange(len(source)) / rate
            native.read.side_effect = [(native.samples, stamps), (source, stamps)]
            native.command.return_value = dict(outputFrames=0, rendered=500, inputDrops=0,
                                               overflows=0, clockErrors=0, underruns=underruns)
            commands = queue.Queue()
            commands.mix = dict(channels={}, master=dict(gain=0, mute=True), original=True)
            commands.empty = Mock(side_effect=[True, True, False])
            config = dict(rate=rate, channels={}, profile="buffered", source="virtual", output="speakers")
            with patch("realtime_worker.Separator") as separator, patch("realtime_worker.emit") as emit, \
                 patch("realtime_worker.time.monotonic", side_effect=[1, 2, 3]):
                monitor_source(native, config, commands)
            separator.assert_not_called()
            native.mix.assert_called_once_with(**commands.mix)
            self.assertFalse(native.command.call_args_list[0].args[1]["test"])
            stems, original, times, count = native.write.call_args.args
            self.assertEqual(count, len(source))
            self.assertFalse(stems.any())
            np.testing.assert_array_equal(original, source)
            np.testing.assert_array_equal(times, stamps)
            messages = [call.kwargs["message"] for call in emit.call_args_list if call.args == ("phase",)]
            self.assertIn("暂无信号", messages[0])
            self.assertIn("已检测到", messages[1])
            native.close.assert_called_once()
            self.assertFalse(commands.opened)

    def test_peak_reports_run_independently_of_model_hops_and_stop_before_close(self):
        from unittest.mock import Mock, call
        stop = Mock()
        stop.wait.side_effect = [False, False, True]
        native = Mock()
        peaks = [{s: value for s in STEMS} for value in (1.2, .01)]
        native.levels.side_effect = peaks
        with patch("realtime_worker.emit") as output:
            report_levels(native, stop)
        self.assertEqual(native.levels.call_count, 2)
        self.assertEqual(stop.wait.call_args_list, [call(.05)] * 3)
        self.assertEqual(output.call_args_list, [call("levels", levels=p) for p in peaks])

    def test_contiguous_queue_reuses_storage_and_never_overwrites_live_frames(self):
        q = FrameQueue(7, np.float32, 2)
        storage = q.buffer
        samples = np.arange(20, dtype=np.float32).reshape(10, 2)
        self.assertTrue(q.append(samples[:6]))
        q.consume(3)
        self.assertTrue(q.append(samples[6:]))
        self.assertFalse(q.append(samples[:1]))
        np.testing.assert_array_equal(q[:], samples[3:])
        self.assertIs(q.buffer, storage)
        q.consume(7)
        self.assertEqual(len(q), 0)
        with self.assertRaises(ValueError):
            q.consume(1)

    def test_capture_failure_or_stale_output_restores_every_layer(self):
        import torch
        separator = DemucsSeparator.__new__(DemucsSeparator)
        separator.torch, separator.device = torch, 'cpu'
        separator.window = np.zeros((16, 2), np.float32)
        model = torch.nn.Sequential(torch.nn.Identity(), torch.nn.Identity())
        model.encoder = list(model)
        model.tencoder = model.decoder = model.tdecoder = []
        model.crosstransformer = SimpleNamespace(layers=[], layers_t=[])
        separator.model = model
        originals = [block.forward for block in model]
        stream = SimpleNamespace(wait_stream=lambda other: None)
        with patch.object(torch.cuda, 'Stream', return_value=stream), \
                patch.object(torch.cuda, 'current_stream', return_value=stream), \
                patch.object(torch.cuda, 'stream', return_value=nullcontext()):
            for failure in (RuntimeError('capture failed'), lambda x: torch.zeros_like(x)):
                with patch('realtime_demucs.capture_block', side_effect=[lambda x: x, failure]):
                    self.assertFalse(separator.prepare_cuda())
                    self.assertEqual([block.forward for block in model], originals)
                    self.assertFalse(any(block._forward_pre_hooks for block in model))

    def test_cuda_replay_tracks_new_input_at_every_step(self):
        import torch
        if not torch.cuda.is_available():
            self.skipTest('CUDA unavailable')
        separator = DemucsSeparator.__new__(DemucsSeparator)
        separator.torch, separator.device = torch, 'cuda'
        separator.window = np.zeros((16, 2), np.float32)
        model = torch.nn.Sequential(torch.nn.ReLU(), torch.nn.Sigmoid()).cuda().eval()
        model.encoder = list(model)
        model.tencoder = model.decoder = model.tdecoder = []
        model.crosstransformer = SimpleNamespace(layers=[], layers_t=[])
        separator.model = model
        self.assertTrue(separator.prepare_cuda())
        with torch.inference_mode():
            for _ in range(3):
                x = torch.randn(1, 2, 16, device='cuda')
                torch.testing.assert_close(model(x), torch.sigmoid(torch.relu(x)))

    def test_demucs_maps_model_channels_to_mixer_and_crossfades_each_stem(self):
        import realtime_demucs as d
        separator = DemucsSeparator.__new__(DemucsSeparator)
        separator.hop, separator.past = 8, 4
        separator.window = np.zeros((16, 2), np.float32)
        separator.fade = np.array([[0], [1]], np.float32)
        separator.previous = None
        names = ["drums", "bass", "other", "vocals", "guitar", "piano"]
        separator.indices = [names.index(name) for name in d.STEMS]
        raw = np.arange(6, dtype=np.float32)[:, None, None] * np.ones((6, 10, 2), np.float32)
        data = np.zeros((8, 2), np.float32)
        with patch.object(separator, 'estimate', side_effect=[raw, raw + 1]):
            first, second = separator.step(data), separator.step(data)
        np.testing.assert_array_equal(first[0, ::2], [3, 1, 0, 2, 4, 5])
        np.testing.assert_array_equal(second[0], first[0])
        np.testing.assert_array_equal(second[1:], first[1:] + 1)

    def test_clock_drift_remains_bounded_for_fifteen_minutes(self):
        for rate in (44100, 48000):
            for hop, reserve in ((.06, .04), (.32, .04), (.5, .24), (.08, .020), (.08, .085), (.16, .070), (.16, .110), (.24, .24)):
                frames = round(rate * hop)
                for ppm in (-1000, 0, 1000):
                    controller = DriftController(rate)
                    depth = controller.target = rate * reserve
                    for _ in range(round(900 / hop)):
                        correction = controller.adjustment(depth, frames)
                        depth += correction - frames * ppm / 1e6
                        self.assertGreater(depth, rate * reserve * .5)
                        self.assertLess(depth, rate * reserve * 1.5)
                        self.assertLessEqual(abs(correction), frames * .002 + 1)

    def test_streaming_windows_preserve_time_across_44100_and_48000(self):
        import soxr
        from realtime_model import RATE, PROFILES
        for rate in (44100, 48000):
            t = np.arange(rate * 3, dtype=np.float64) / rate
            original = np.column_stack([np.sin(440 * 2*np.pi*t), np.cos(700 * 2*np.pi*t)]).astype(np.float32)
            down = soxr.ResampleStream(rate, RATE, 2, quality="LQ")
            pieces = [down.resample_chunk(original[n:n+1024]) for n in range(0, len(original), 1024)]
            model_input = np.concatenate(pieces)
            for profile in PROFILES:
                # An identity separator isolates stream alignment and crossfades
                # from model quality. Use the production warm start and hop crop.
                separator = Separator.__new__(Separator)
                separator.reset(profile)
                separator.estimate = lambda audio: np.tile(audio, (1, 4))
                separator.window[-separator.future:] = model_input[:separator.future]
                up = soxr.ResampleStream(RATE, rate, 8, quality="LQ")
                blocks = []
                for n in range(separator.future, len(model_input) - separator.hop, separator.hop):
                    blocks.append(up.resample_chunk(separator.step(model_input[n:n+separator.hop])))
                output = np.concatenate(blocks)
                self.assertGreater(len(output), rate)
                np.testing.assert_allclose(output[200:-200], np.tile(original[200:len(output)-200], (1, 4)),
                                           atol=.001)

    def test_slow_live_mixer_does_not_stop_on_overflows_clock_errors_or_capture_loss(self):
        result, progress = self._run_with_device_clock(playback=True, underruns=10, overload=True)
        self.assertFalse(result)
        self.assertEqual(len(progress), 21)
        result, _ = self._run_with_device_clock(overload=True)
        self.assertFalse(result[0]['result']['passed'])
        self.assertGreater(result[0]['result']['inputDrops'], 0)

    def test_overloaded_capture_realigns_stems_and_original_until_explicit_stop(self):
        native, model, commands = Mock(), Mock(hop=3840), queue.Queue()
        rate = 48000
        model.step.return_value = np.zeros((3840, 8), np.float32)
        offsets = []
        def read():
            i = native.read.call_count
            if i == 60:
                commands.put({'op': 'stop'})
            # Adding a large Python integer promotes float32 to float64 on NumPy 1.x.
            data = np.arange((i - 1) * 8192, i * 8192, dtype=np.float32)
            return np.column_stack([data, data]), data.astype(np.float64) / rate
        def write(data, source, timestamps, count):
            np.testing.assert_allclose(source[:, 0], timestamps * rate, atol=1e-5)
            offsets.append(source[0, 0])
        native.read.side_effect = read
        native.write.side_effect = write
        native.command.return_value = dict(rendered=0, outputFrames=0, inputDrops=2, overflows=2, clockErrors=2)
        args = SimpleNamespace(model_root="weights", device="vulkan", native="audio.dll", test=False)
        config = dict(model="sprime-v2", profile="lowLatency", channels={}, rate=rate, source="virtual", output="speakers")
        with patch("realtime_worker.StreamingSeparator", return_value=model), patch("realtime_worker.emit") as emit, \
             patch("realtime_worker.time.monotonic", side_effect=[0, 1, 6, 7] + list(range(8, 80))), patch("realtime_worker.threading.Thread"):
            run(args, native, config, commands)
        self.assertGreater(model.reset.call_count, 1)
        self.assertGreater(offsets[-1], 8192 * 50)
        self.assertTrue(any(c.kwargs.get('phase') == 'running' for c in emit.call_args_list))
        self.assertTrue(any(c.kwargs.get('metrics', {}).get('inputDrops', 0) > 2 for c in emit.call_args_list))

    def test_strip_targets_include_multisolo_mute_pan_and_eq(self):
        from realtime_worker import Native
        targets = []
        native = Native.__new__(Native)
        master = []
        def publish(values, volume, original):
            targets.extend(values)
            master.append((volume, original))
        native.lib = SimpleNamespace(bb_set_mix=publish)
        channels = {s:dict(gain=0,pan=0,low=0,mid=0,high=0,solo=False,mute=False) for s in STEMS}
        channels['vocals'].update(gain=-6,pan=-1,low=6,solo=True)
        channels['drums'].update(solo=True,mute=True)
        native.mix(channels)
        np.testing.assert_allclose(np.array(targets).reshape(6,5)[:4,:2], [[10**(-6/20),0],[0,0],[0,0],[0,0]],rtol=1e-6)
        self.assertAlmostEqual(targets[2],10**(.3),places=6)
        self.assertEqual(master[0], (1, 0))
        native.mix(channels, dict(gain=-6, mute=False), original=True)
        native.mix(channels, dict(gain=6, mute=True), original=True)
        self.assertEqual(master[1:], [(10**(-6/20), 1), (0, 1)])
        self.assertEqual(targets[:30], targets[30:60])

    def test_master_peak_packet_and_aligned_device_frames(self):
        from realtime_worker import Native
        native = Native.__new__(Native)
        native.padded = np.empty((0, 12), np.float32)
        def read(peaks):
            peaks[:] = [.25, 0, 0, .75, 0, 0, .5, .25, .5]
        def write(stems, source, timestamps, size, count):
            self.assertEqual((size, count), (3, 4))
            self.assertEqual(stems[25], 17.)
            self.assertEqual(stems[8], 0.)
            self.assertEqual(source[5], .75)
            self.assertEqual(timestamps[2], 3.)
            return count - 1  # partial writes must not stop the session
        native.lib = SimpleNamespace(bb_mix_levels=read, bb_write_mix=write)
        levels = native.levels()
        self.assertEqual((levels["left"], levels["right"]), (.5, .25))
        self.assertAlmostEqual(levels["reductionDb"], 6.0206, places=4)
        data = np.arange(24).reshape(3, 8)
        source = np.full((3, 2), .75)
        self.assertEqual(native.write(data, source, [1., 2., 3.], 4), 3)
        with self.assertRaises(ValueError):
            native.write(data, source[1:], [1., 2., 3.], 4)

    def test_device_or_permission_failure_always_closes_opened_native_session(self):
        class NativeFailure:
            closed = False
            def command(self, op, config=None):
                if op == 'bb_stats':
                    raise RuntimeError('DEVICE_OR_PERMISSION_LOST')
            def mix(self, channels, master=None): pass
            def close(self):
                self.closed = True
        separator = SimpleNamespace(window=np.zeros((8, 2)), previous=None)
        for message in ('DEVICE_OR_PERMISSION_LOST',):
            native = NativeFailure()
            with patch('realtime_worker.Separator', return_value=separator), patch('realtime_worker.time.monotonic', side_effect=[0, 6, 7, 8]), patch('realtime_worker.emit'):
                with self.assertRaisesRegex(RuntimeError, message):
                    run(SimpleNamespace(model_root='', device='cpu', test=False), native,
                        dict(profile='smooth', channels={}, rate=48000, source='virtual', output='speakers'), queue.Queue())
            self.assertTrue(native.closed)

    def test_probe_detects_route_not_silence_or_unrelated_audio(self):
        for rate in (44100, 48000):
            signal = np.roll(probe_signal(rate), 239)
            self.assertGreater(verify_probe(np.column_stack((signal, signal)), rate), .99)
            self.assertEqual(verify_probe(np.zeros((rate, 2)), rate), 0)
            self.assertLess(verify_probe(np.random.default_rng(9).normal(0, .01, (rate, 2)), rate), .1)

    def test_gate_rejects_deadline_failures_and_unknown_clocks(self):
        stats = dict(inputDrops=0, underruns=0, overflows=0, clockErrors=0, maxLatencyMs=450)
        self.assertTrue(evaluate(stats, stats, [40] * 500, 'smooth', True)['passed'])
        self.assertFalse(evaluate(stats, stats, [40] * 500, 'lowLatency', True)['passed'])
        for field in ('inputDrops', 'underruns', 'overflows', 'clockErrors', 'lateFrames'):
            self.assertFalse(evaluate({**stats, field: 1}, stats, [40] * 500, 'smooth', True)['passed'])
        self.assertFalse(evaluate(stats, stats, [40] * 499 + [321], 'smooth', True)['passed'])
        self.assertFalse(evaluate(stats, stats, [257] * 500, 'smooth', True)['passed'])
        self.assertFalse(evaluate(stats, stats, [40], 'smooth', False)['passed'])
        self.assertFalse(evaluate(stats, stats, [], 'smooth', True)['passed'])


if __name__ == '__main__':
    unittest.main()
