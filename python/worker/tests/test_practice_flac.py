import json
from pathlib import Path
import sys
import tempfile
import unittest

import numpy as np
import soundfile as sf

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from practice_flac import base_duration, encode, write_stem


class PracticeFlacTests(unittest.TestCase):
    def test_tail_samples_antiphase_and_pcm_quantization(self):
        frames = 88205
        x = np.zeros((frames, 2), dtype=np.float32)
        x[140:300, 0] = .8
        x[140:300, 1] = -.8
        x[-5:] = 1.25
        x[0, :] = -1.4
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            source = folder / 'source.wav'
            sf.write(source, x, 44100, subtype='FLOAT')
            write_stem(source, folder, 'guitar', .7, frames, .5)
            pcm, rate = sf.read(folder/'guitar.flac', dtype='int32')
            expected = np.clip(np.rint((x*np.float32(.7)).astype(np.float64)*2**31),
                               -2**31, 2**31-1).astype(np.int32) & np.int32(-256)
            np.testing.assert_array_equal(expected, pcm)
            self.assertEqual(rate, 44100)
            peaks = json.loads((folder/'guitar.peaks.json').read_text())
            self.assertEqual(len(peaks['max']), 1800)
            self.assertEqual(peaks['max'][3], 0)
            self.assertGreater(peaks['max'][-1], 32767)
            self.assertLess(peaks['min'][0], -32767)
            self.assertEqual(base_duration(frames), (88200, 2000))

    def test_incomplete_stem_set_does_not_publish(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)/'new'
            with self.assertRaises(ValueError):
                encode({}, path, 1., 441)
            self.assertFalse(path.exists())


if __name__ == '__main__':
    unittest.main()
