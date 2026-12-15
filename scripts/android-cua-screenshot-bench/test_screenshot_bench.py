import unittest
from screenshot_bench import summarize


def sample(i, fmt, total, mode="warm", **extra):
    return dict(pair=i, format=fmt, mode=mode, ok=True, width=240, height=480,
                bytes=100, capture_ns=200_000, encode_ns=200_000,
                total_ns=total * 1_000_000) | extra


def fixture(jpeg, png):
    return [sample(i, fmt, n) for fmt, values in (("jpeg", jpeg), ("png", png))
            for i, n in enumerate(values, 1)]


class ScreenshotBenchTest(unittest.TestCase):
    def test_parity(self):
        row = summarize(fixture([5, 6, 7], [4, 5, 7]), 3)["warm"]
        self.assertEqual(row["status"], "observed_parity")
        self.assertEqual(row["paired_png_minus_jpeg_total_ms"], -1)
        self.assertEqual(row["png"]["total_ms"]["p90"], 7)

    def test_tail_regression(self):
        self.assertEqual(summarize(fixture([5, 6, 7], [4, 5, 8]), 3)["warm"]["status"], "regression")

    def test_failed_trials_retained(self):
        rows = fixture([5, 6, 7], [4, 5, 6])
        rows[-1] = sample(3, "png", 0, ok=False, reason="capture unavailable")
        row = summarize(rows, 2)["warm"]
        self.assertEqual(row["status"], "regression")
        self.assertEqual(row["counts"]["png"], {"attempts": 3, "successes": 2})
        self.assertEqual(row["failed_pairs"], 1)

    def test_incomplete(self):
        row = summarize(fixture([5, 6, 7], [4, 5]), 2)["warm"]
        self.assertEqual(row["missing_pairs"], 1)
        self.assertEqual(row["status"], "insufficient")

    def test_duplicate_mismatched_geometry_and_bad_fields_rejected(self):
        for bad in (sample(1, "png", 8), sample(2, "png", 8, width=241),
                    sample(2, "png", 8, bytes=True), sample(2, "png", 8, capture_ns=8_000_000)):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                summarize(fixture([5, 6], [4]) + [bad], 2)

    def test_cold_warm_separate(self):
        rows = fixture([5, 6], [4, 5])
        rows += [sample(1, "jpeg", 9, mode="cold"), sample(1, "png", 6, mode="cold")]
        result = summarize(rows, 2)
        self.assertEqual(result["cold"]["status"], "insufficient")
        self.assertEqual(result["warm"]["status"], "observed_parity")


if __name__ == "__main__":
    unittest.main()
