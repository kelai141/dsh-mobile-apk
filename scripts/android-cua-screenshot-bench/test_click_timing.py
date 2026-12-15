import unittest

from click_timing import rows_for, summary


class ClickTimingTest(unittest.TestCase):
    def test_failures_are_not_dropped_and_request_is_separate(self):
        markers = [{"testId": "one", "phase": "dispatch-receipt", "atMs": 17, "ms": 5, "nativeCallId": "abc"},
                   {"testId": "one", "phase": "tool-return", "atMs": 20, "ms": 8}]
        trials = [{"testId": "one", "mode": "click-only", "outcome": "applied", "nativeCallId": "abc",
                   "nativeMs": {"node-resolve": 1, "action-return": 2}, "nextModelAtMs": 24},
                  {"testId": "two", "mode": "click-only", "outcome": "unknown"}]
        result = list(rows_for(trials, markers))
        self.assertEqual(result[0]["phaseMs"]["tool-return-to-next-model"], 4)
        self.assertEqual(summary(result)["click-only"]["attempted"], 2)
        self.assertEqual(summary(result)["click-only"]["outcomes"], {"applied": 1, "unknown": 1})
        self.assertEqual(result[1]["missingPhases"][0], "bridge-preflight")

    def test_receipt_span_requires_same_call_and_clock(self):
        marker = {"testId": "one", "phase": "dispatch-receipt", "atMs": 17, "ms": 5, "nativeCallId": "abc"}
        trial = {"testId": "one", "mode": "reset", "outcome": "unknown", "nativeCallId": "some-other-call",
                 "nativeMs": {"node-resolve": 3}}
        with self.assertRaisesRegex(ValueError, "call ID"):
            list(rows_for([trial], [marker]))
        with self.assertRaisesRegex(ValueError, "same clock"):
            list(rows_for([{**trial, "nativeMs": {}, "nextModelAtMs": 10}],
                          [{**marker, "phase": "tool-return"}]))
