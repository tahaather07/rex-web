import time
import unittest

import limits


class TestLimitsParsing(unittest.TestCase):
    def test_parse_claude_usage(self):
        sample = {
            "five_hour": {"utilization": 61.0, "utilization_precise": 60.2, "resets_at": "2026-12-21T14:20:00+00:00"},
            "seven_day": {"utilization": 77.0, "utilization_precise": 76.3, "resets_at": "2026-12-22T22:00:00+00:00"},
            "seven_day_sonnet": None,
            "seven_day_opus": {"utilization": 12.5, "resets_at": "2026-12-22T22:00:00+00:00"},
            "extra_usage": {"is_enabled": False},
        }
        res = limits.parse_claude_usage(sample, subscription_type="team", rate_limit_tier="default_claude_max_5x")
        self.assertEqual(res["provider"], "claude")
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["plan"], "Team · Max 5x")
        self.assertEqual(len(res["windows"]), 3)
        self.assertEqual(res["windows"][0]["label"], "5-Hour Session")
        self.assertEqual(res["windows"][0]["used_percent"], 60.2)
        self.assertEqual(res["windows"][0]["remaining_percent"], 39.8)
        self.assertEqual(res["windows"][2]["label"], "7-Day Opus")
        self.assertEqual(res["windows"][2]["remaining_percent"], 87.5)

    def test_parse_codex_usage(self):
        sample = {
            "email": "user@example.com",
            "plan_type": "free",
            "rate_limit": {
                "allowed": True,
                "limit_reached": False,
                "primary_window": {
                    "used_percent": 12,
                    "limit_window_seconds": 2592000,
                    "reset_after_seconds": 705725,
                    "reset_at": 1798562365,
                },
                "secondary_window": None,
            },
            "code_review_rate_limit": {
                "primary_window": {
                    "used_percent": 40,
                    "limit_window_seconds": 604800,
                    "reset_at": 1798562365,
                }
            },
        }
        res = limits.parse_codex_usage(sample)
        self.assertEqual(res["provider"], "codex")
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["account"], "user@example.com")
        self.assertEqual(res["plan"], "Free")
        self.assertEqual(len(res["windows"]), 2)
        self.assertEqual(res["windows"][0]["label"], "30-Day Window")
        self.assertEqual(res["windows"][0]["remaining_percent"], 88.0)
        self.assertTrue(res["windows"][0]["resets_at"].endswith("+00:00"))
        self.assertEqual(res["windows"][1]["label"], "Code Review · 7-Day Window")

    def test_parse_antigravity_usage(self):
        sample = {
            "status": "SUCCESS",
            "command": {
                "name": "usage",
                "data": {
                    "groups": [
                        {
                            "name": "Gemini Models",
                            "buckets": [
                                {
                                    "id": "gemini-weekly",
                                    "name": "Weekly Limit Remaining",
                                    "window": "weekly",
                                    "remaining_fraction": 0.77,
                                    "reset_time": "2026-12-28T07:36:07Z",
                                },
                                {
                                    "id": "gemini-5h",
                                    "name": "Five Hour Limit Remaining",
                                    "window": "5h",
                                    "remaining_fraction": 0.8,
                                    "reset_time": "2026-12-21T17:00:00Z",
                                },
                            ],
                        },
                        {
                            "name": "Claude and GPT models",
                            "buckets": [
                                {
                                    "id": "3p-weekly",
                                    "name": "Weekly Limit Remaining",
                                    "window": "weekly",
                                    "remaining_fraction": 0.5,
                                    "reset_time": "2026-12-25T13:49:09Z",
                                }
                            ],
                        },
                    ]
                },
            },
        }
        res = limits.parse_antigravity_usage(sample)
        self.assertEqual(res["provider"], "antigravity")
        self.assertEqual(res["status"], "ok")
        self.assertEqual(len(res["windows"]), 3)
        self.assertEqual(res["windows"][0]["label"], "Gemini · Weekly")
        self.assertEqual(res["windows"][0]["remaining_percent"], 77.0)
        self.assertEqual(res["windows"][0]["used_percent"], 23.0)
        self.assertEqual(res["windows"][2]["label"], "3P · Weekly")
        self.assertEqual(res["windows"][2]["remaining_percent"], 50.0)

    def test_validate_rejects_tokens(self):
        bad = {
            "host_id": "abc-123",
            "name": "work-laptop",
            "providers": [
                {
                    "provider": "claude",
                    "label": "Claude Code",
                    "status": "ok",
                    "access_token": "should-be-rejected",
                    "windows": [],
                }
            ],
        }
        rep, err = limits.validate_limits_report(bad)
        self.assertIsNone(rep)
        self.assertIn("token", err.lower())

    def test_store_matching_and_ttl(self):
        store = limits.LimitsStore(ttl_s=60)
        now = time.time()
        rep, err = limits.validate_limits_report({
            "host_id": "host-aaa",
            "name": "rex-work-laptop",
            "ips": ["100.123.27.24"],
            "providers": [
                {
                    "provider": "claude",
                    "label": "Claude Code",
                    "status": "ok",
                    "plan": "Team · Max 5x",
                    "windows": [{"id": "five_hour", "label": "5-Hour Session", "used_percent": 30, "resets_at": None}],
                }
            ],
        })
        self.assertEqual(err, "")
        assert rep is not None
        store.put(rep, now=now)

        # Match by host_id
        hit = store.limits_for({"host_id": "host-aaa", "label": "other"}, now=now + 10)
        self.assertIsNotNone(hit)
        self.assertEqual(hit["providers"][0]["windows"][0]["remaining_percent"], 70.0)

        # Match by short name (strips rex-)
        hit_name = store.limits_for({"id": "work-laptop"}, now=now + 10)
        self.assertIsNotNone(hit_name)

        # Match by IP
        hit_ip = store.limits_for({"id": "unknown", "ip": "100.123.27.24"}, now=now + 10)
        self.assertIsNotNone(hit_ip)

        # Expired after TTL
        self.assertIsNone(store.limits_for({"host_id": "host-aaa"}, now=now + 61))


if __name__ == "__main__":
    unittest.main()
