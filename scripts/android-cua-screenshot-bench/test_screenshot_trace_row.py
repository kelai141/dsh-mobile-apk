import unittest

from screenshot_trace_row import CAPTURE, ENCODE, TOTAL, combine


def fixture():
    return [dict(name=TOTAL, ts="100", dur="40"),
            dict(name=next(iter(CAPTURE)), ts="104", dur="10"),
            dict(name=ENCODE, ts="119", dur="15")]


class TracePerfTest(unittest.TestCase):
    def test_phases(self):
        row = combine({"ok": True, "format": "png"}, fixture())
        self.assertEqual((row["backend"], row["capture_ns"], row["encode_ns"], row["total_ns"]),
                         ("a11y", 10, 15, 40))

    def test_bad_spans_rejected(self):
        total, capture, encode = fixture()
        for slices in ([total, capture], [total, capture, encode, capture], [total, capture, encode | {"ts": "105"}]):
            with self.subTest(slices=slices), self.assertRaises(ValueError):
                combine({"ok": True}, slices)

    def test_failure_retained_without_trace(self):
        self.assertEqual(combine({"ok": False, "reason": "refused"}, []), {"ok": False, "reason": "refused"})


if __name__ == "__main__":
    unittest.main()
