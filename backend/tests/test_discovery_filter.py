import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from tailscale_discovery import _drop_rex_siblings, _is_funnel_ingress  # noqa: E402


class FunnelIngressFilterTests(unittest.TestCase):
    def test_filters_funnel_ingress_nodes(self) -> None:
        self.assertTrue(_is_funnel_ingress({"HostName": "funnel-ingress-node", "DNSName": ""}))
        self.assertTrue(_is_funnel_ingress({"HostName": "x", "DNSName": "funnel-ingress-node.tail1.ts.net."}))

    def test_keeps_real_machines(self) -> None:
        self.assertFalse(_is_funnel_ingress({"HostName": "rex-dev-laptop", "DNSName": "rex-dev-laptop.tail1.ts.net."}))
        self.assertFalse(_is_funnel_ingress({}))


def _dev(name: str, os_name: str, **kw):
    return {"id": name, "dns_name": f"{name}.tail1.ts.net", "os": os_name, **kw}


class RexSiblingTests(unittest.TestCase):
    def ids(self, devs):
        return [d["id"] for d in _drop_rex_siblings(devs)]

    def test_exact_and_suffix_names_pair(self) -> None:
        devs = [
            _dev("rex-dev-laptop", "linux", rex_detected=True),
            _dev("dev-laptop", "linux"),
            _dev("rex-mac-laptop", "macos", rex_detected=True),
            _dev("alice-mac-laptop", "macos"),
        ]
        self.assertEqual(self.ids(devs), ["rex-dev-laptop", "rex-mac-laptop"])

    def test_keeps_unrelated_and_other_os(self) -> None:
        devs = [
            _dev("rex-dev-laptop", "linux", rex_detected=True),
            _dev("other-pc", "windows"),
            _dev("dev-laptop", "windows"),
            _dev("phone-1", "android"),
        ]
        self.assertEqual(self.ids(devs), ["rex-dev-laptop", "other-pc", "dev-laptop", "phone-1"])

    def test_never_drops_self_or_rex_detected(self) -> None:
        devs = [
            _dev("rex-desktop-pc", "windows", rex_detected=True),
            _dev("desktop-pc", "windows", is_self=True),
            _dev("desktop-pc2", "windows", rex_detected=True),
        ]
        self.assertEqual(self.ids(devs), ["rex-desktop-pc", "desktop-pc", "desktop-pc2"])

    def test_no_rex_nodes_is_noop(self) -> None:
        devs = [_dev("dev-laptop", "linux")]
        self.assertEqual(self.ids(devs), ["dev-laptop"])


if __name__ == "__main__":
    unittest.main()
