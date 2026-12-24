import contextlib
import io
import json
import math
from pathlib import Path
import runpy
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import numpy as np
import soundfile as sf
import soxr

WORKER = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(WORKER))
import offline_subroformer as offline
import worker


class ExampleSeparator:
    """Different gains and window contexts expose swapped channels and seam errors."""

    def __init__(self):
        self.calls = 0

    def estimate(self, audio):
        self.calls += 1
        return np.concatenate([audio * gain for gain in (1., 2., 3., 4.)], axis=1)


def fixture(frames, channels=2):
    data = np.zeros((frames, channels), np.float32)
    data[0, 0] = .25
    data[frames // 2, -1] = -.5
    data[-1, 0] = .125
    return data


class OfflineSubroformerTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.input = self.root / "输入.wav"
        self.output = self.root / "result"

    def invoke(self, separator):
        torch = SimpleNamespace(get_num_threads=lambda: 2, set_num_threads=Mock(), set_num_interop_threads=Mock())
        stream = io.StringIO()
        with patch.dict(sys.modules, {"torch": torch}), patch.dict(worker.os.environ, {}), \
                patch.object(offline, "Separator", return_value=separator) as construct, \
                contextlib.redirect_stdout(stream):
            code = worker.main(["separate-subroformer", "--input", str(self.input),
                                "--output", str(self.output), "--model-root", str(self.root),
                                "--device", "cpu"])
        construct.assert_called_once_with(self.root.resolve(), "cpu", "buffered")
        records = [json.loads(line) for line in stream.getvalue().splitlines()]
        self.assertTrue(all(item["protocol"] == 2 for item in records))
        return code, records

    def test_matches_offline_reference_at_exact_and_partial_window_boundaries(self):
        baseline = runpy.run_path(str(WORKER.parents[1] / "scripts/test-subroformer-quality.py"))["render_offline"]
        window, hop = offline.WINDOW, offline.HOP
        self.assertEqual((window, hop), (96000, 24000))
        for frames in [1, window - 1, window, window + 1, window + hop, window + 3 * hop + 19]:
            with self.subTest(frames=frames):
                mix = fixture(frames)
                def estimate(audio):
                    return ExampleSeparator().estimate(audio) + audio.mean() + np.float32(.01)
                separator = SimpleNamespace(estimate=Mock(side_effect=estimate))
                expected = baseline(separator, mix, [])
                calls = separator.estimate.call_count
                separator.estimate.reset_mock()
                blocks = (mix[i:i+12871] for i in range(0, frames, 12871))
                rendered = list(offline.render(separator, blocks))
                self.assertEqual(separator.estimate.call_count, calls)
                self.assertEqual([last for _, last in rendered], [False] * (len(rendered) - 1) + [True])
                np.testing.assert_array_equal(np.concatenate([data for data, _ in rendered]), expected)

    def test_does_not_collect_the_entire_input_before_yielding(self):
        # A virtual one-hour stream. Reading more than the first few blocks fails.
        class Input:
            frames, channels, samplerate = 3600 * 44100, 2, 44100
            reads = 0

            def read(self, count, **_options):
                self.reads += 1
                if count > 44100 or self.reads > 3:
                    raise AssertionError("unexpected read-ahead")
                return np.zeros((count, 2), np.float32)

        source = Input()
        data, last = next(offline.render(ExampleSeparator(), offline.model_input(source)))
        self.assertEqual(data.shape, (24000, 8))
        self.assertFalse(last)

    def test_worker_outputs_four_aligned_wavs_in_application_order_and_full_file_stats(self):
        for rate, frames, channels in [(44100, 119073, 2), (48000, 96001, 2), (32000, 103, 1),
                                       (44100, 1, 1), (192000, 1, 1)]:
            with self.subTest(rate=rate, frames=frames, channels=channels):
                audio = fixture(frames, channels)
                sf.write(self.input, audio, rate, subtype="FLOAT")
                code, events = self.invoke(ExampleSeparator())
                self.assertEqual(code, 0, events[-1])
                result = events[-1]
                self.assertEqual(result["modelRevision"], "subroformer-base-perceptual-fp16-c0ac06e4")
                self.assertEqual(result["type"], "result")
                self.assertEqual(result["device"], "cpu")
                count = math.ceil(frames * 44100 / rate)
                self.assertEqual((result["frames"], result["sampleRate"], result["channels"]), (count, 44100, 2))
                self.assertEqual(list(result["files"]), ["vocals", "drums", "bass", "other"])
                self.assertEqual(set(result["stats"]), set(result["files"]))
                progress = [event["progress"] for event in events[:-1]]
                self.assertEqual(progress, sorted(progress))
                self.assertEqual((progress[0], progress[-1]), (0., 1.))
                if channels == 1:
                    audio = audio.repeat(2, axis=1)
                if (rate, frames) == (192000, 1):
                    audio = np.pad(audio, ((0, 3), (0, 0)))
                ref = soxr.resample(soxr.resample(audio, rate, 48000), 48000, 44100)
                ref = np.pad(ref, ((0, max(0, count - len(ref))), (0, 0)))[:count]
                for name, gain in zip(("vocals", "bass", "drums", "other"), (1, 2, 3, 4)):
                    path = result["files"][name]
                    data, sample_rate = sf.read(path, always_2d=True)
                    self.assertEqual((sf.info(path).subtype, sample_rate), ("FLOAT", 44100))
                    self.assertEqual(data.shape, (count, 2))
                    np.testing.assert_allclose(data, ref * gain, atol=1e-6)
                    stats = result["stats"][name]
                    self.assertAlmostEqual(stats["peak"], float(np.max(np.abs(data))))
                    self.assertAlmostEqual(stats["mean"], float(np.mean(data)))
                    self.assertAlmostEqual(stats["rms"], float(np.sqrt(np.mean(data**2))))

    def test_mid_song_cancellation_cleans_staging_without_replacing_previous_results(self):
        sf.write(self.input, fixture(150001), 44100, subtype="FLOAT")
        self.output.mkdir()
        old = self.output / "vocals.wav"
        old.write_bytes(b"previous")
        separator = SimpleNamespace(estimate=Mock(side_effect=[np.zeros((96000, 8), np.float32), KeyboardInterrupt()]))
        code, records = self.invoke(separator)
        self.assertEqual((code, records[-1]["code"]), (130, "CANCELLED"))
        self.assertEqual(list(self.output.iterdir()), [old])
        self.assertEqual(old.read_bytes(), b"previous")

    def test_invalid_samples_are_never_published(self):
        sf.write(self.input, fixture(500), 44100, subtype="FLOAT")
        separator = SimpleNamespace(estimate=lambda _: np.full((96000, 8), np.nan, dtype=np.float32))
        code, records = self.invoke(separator)
        self.assertEqual(code, 1)
        self.assertIn("INVALID_SUBROFORMER_OUTPUT", records[-1]["message"])
        self.assertFalse(list(self.output.iterdir()))

    def test_publication_failure_restores_all_previous_files(self):
        self.output.mkdir()
        stage = self.root / "stage"
        stage.mkdir()
        targets = {name: self.output / (name + ".wav") for name in offline.STEMS}
        for name, target in targets.items():
            target.write_bytes(b"previous")
            if name != "bass":
                (stage / target.name).write_bytes(b"new")
        with self.assertRaises(FileNotFoundError):
            offline.publish(stage, targets)
        self.assertTrue(all(path.read_bytes() == b"previous" for path in targets.values()))
