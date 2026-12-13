from pathlib import Path
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import worker


class BatchTests(unittest.TestCase):
    def test_only_weights_are_reused(self):
        batch = worker.CpuBatch()
        first, second = Mock(), Mock()
        with patch.object(worker, "verified_bundle", side_effect=[Path("a"), Path("a"), Path("b")]) as verify, \
                patch.object(worker, "make_separator", side_effect=[object(), object()]) as make:
            a, hit = batch.get(Path("models"), first)
            self.assertFalse(hit)
            batch.forward(1)
            b, hit = batch.get(Path("models"), second)
            batch.forward(2)
            self.assertTrue(hit)
            self.assertIs(a, b)
            first.assert_called_once_with(1)
            second.assert_called_once_with(2)
            c, hit = batch.get(Path("new"), second)
            self.assertIsNot(a, c)
            self.assertFalse(hit)
            self.assertEqual(verify.call_count, 3)
            self.assertEqual(make.call_count, 2)

    def test_batch_never_accepts_a_health_check(self):
        with self.assertRaisesRegex(ValueError, "INVALID_CPU_BATCH_COMMAND"):
            worker.main(["probe", "--model-root", "unused"], worker.CpuBatch())
