import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from battery import BatteryStore, parse_pmset, read_linux_battery, validate_report  # noqa: E402


def _supply(root: Path, name: str, **files: str) -> None:
    d = root / name
    d.mkdir()
    for k, v in files.items():
        (d / k).write_text(v + "\n")


class LinuxBatteryTests(unittest.TestCase):
    def test_not_charging_on_ac_counts_as_plugged(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _supply(root, "AC", type="Mains", online="1")
            _supply(root, "BAT0", type="Battery", capacity="98", status="Not charging")
            bat = read_linux_battery(root)
        self.assertEqual(bat, {"percent": 98, "charging": False, "plugged": True, "minutes_left": None})

    def test_discharging_with_energy_gives_time_left(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _supply(root, "AC", type="Mains", online="0")
            _supply(
                root, "BAT0", type="Battery", capacity="50", status="Discharging",
                energy_now="25000000", energy_full="50000000", power_now="10000000",
            )
            bat = read_linux_battery(root)
        self.assertEqual(bat["percent"], 50)
        self.assertFalse(bat["plugged"])
        self.assertEqual(bat["minutes_left"], 150)

    def test_desktop_and_peripheral_batteries_report_none(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _supply(root, "AC", type="Mains", online="1")
            _supply(root, "hidpp_battery_0", type="Battery", scope="Device", capacity="40", status="Discharging")
            self.assertIsNone(read_linux_battery(root))

    def test_missing_directory(self) -> None:
        self.assertIsNone(read_linux_battery(Path("/nonexistent/power_supply")))


class PmsetTests(unittest.TestCase):
    def test_charging(self) -> None:
        out = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1234)\t87%; charging; 1:02 remaining present: true\n"
        self.assertEqual(parse_pmset(out), {"percent": 87, "charging": True, "plugged": True, "minutes_left": None})

    def test_discharging(self) -> None:
        out = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t41%; discharging; 3:45 remaining present: true\n"
        self.assertEqual(parse_pmset(out), {"percent": 41, "charging": False, "plugged": False, "minutes_left": 225})

    def test_no_battery(self) -> None:
        self.assertIsNone(parse_pmset("Now drawing from 'AC Power'\n"))


class ReportValidationTests(unittest.TestCase):
    def test_valid(self) -> None:
        rep, why = validate_report(
            {"host_id": "D4FC7B44-23f9", "name": "work-laptop", "ips": ["100.1.2.3"], "battery": {"percent": 80, "charging": True}}
        )
        self.assertEqual(why, "")
        self.assertEqual(rep["host_id"], "d4fc7b44-23f9")
        self.assertEqual(rep["battery"]["percent"], 80)

    def test_null_battery_is_a_desktop(self) -> None:
        rep, _ = validate_report({"name": "desk", "battery": None})
        self.assertIsNone(rep["battery"])

    def test_rejects_bad_input(self) -> None:
        for bad in (
            [],
            {},
            {"name": "a b"},
            {"name": "x", "battery": {"percent": 101}},
            {"name": "x", "battery": {"percent": "lots"}},
            {"name": "x", "ips": ["1"] * 9},
            {"host_id": "x" * 65},
        ):
            rep, why = validate_report(bad)
            self.assertIsNone(rep, bad)
            self.assertTrue(why)


class StoreMatchingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.store = BatteryStore(ttl_s=300)
        rep, _ = validate_report(
            {"host_id": "hid-1", "name": "work-laptop", "ips": ["100.123.27.24"], "battery": {"percent": 70}}
        )
        self.store.put(rep, now=1000.0)

    def test_matches_by_host_id(self) -> None:
        bat = self.store.battery_for({"id": "something", "status": {"host_id": "HID-1"}}, now=1010.0)
        self.assertEqual(bat["percent"], 70)
        self.assertEqual(bat["updated_at"], 1000.0)

    def test_matches_rex_node_name_to_machine_name(self) -> None:
        bat = self.store.battery_for({"id": "rex-work-laptop", "dns_name": "rex-work-laptop.tail1.ts.net"}, now=1010.0)
        self.assertEqual(bat["percent"], 70)

    def test_matches_by_ip(self) -> None:
        self.assertIsNotNone(self.store.battery_for({"id": "zzz", "ip": "100.123.27.24"}, now=1010.0))

    def test_no_match_and_expiry(self) -> None:
        self.assertIsNone(self.store.battery_for({"id": "other"}, now=1010.0))
        self.assertIsNone(self.store.battery_for({"id": "work-laptop"}, now=1000.0 + 301))


if __name__ == "__main__":
    unittest.main()
