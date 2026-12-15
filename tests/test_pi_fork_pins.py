#!/usr/bin/env python3
"""Product-side fork pin/provenance inventory checks."""
from pathlib import Path
import json
import unittest

ROOT = Path(__file__).resolve().parent.parent


class ForkPinInventoryTest(unittest.TestCase):
    def test_all_seven_forks_have_source_trees_pins_and_manifest_entries(self):
        manifest = json.loads((ROOT / "forks" / "fork-snapshots.manifest.json").read_text())
        names = [fork["name"] for fork in manifest["forks"]]
        self.assertEqual(len(names), 7)
        self.assertEqual(sorted(names), sorted(p.name for p in (ROOT / "forks").iterdir() if p.is_dir() and not p.name.startswith(".")))
        for name in names:
            pin = ROOT / "yolo-packs" / "fork-pins" / name
            lines = pin.read_text().splitlines()
            self.assertEqual(len(lines), 3, name)
            self.assertRegex(lines[0], r"^[0-9a-f]{40}$", name)
            self.assertTrue(lines[1], name)
            self.assertRegex(lines[2], r"^[0-9a-f]{40}$", name)

    def test_fork_quality_table_is_product_owned_and_covers_writable_build(self):
        table = json.loads((ROOT / "tools" / "fork-quality.json").read_text())
        self.assertTrue(table["writableCopy"]["pi-session-search"]["test"])


if __name__ == "__main__":
    unittest.main()
