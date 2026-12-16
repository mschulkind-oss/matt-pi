#!/usr/bin/env python3
"""Pack manifest invariants for the portable product delivery."""
from pathlib import Path
import json
import unittest

ROOT = Path(__file__).resolve().parent.parent


class PackManifestTest(unittest.TestCase):
    def test_extension_forks_guard_pi_automode_host_only(self) -> None:
        pack = json.loads((ROOT / "yolo-packs" / "pi-fork-extensions" / "pack.json").read_text())
        contributions = pack["contributes"]
        lists = [c for c in contributions if c.get("kind") == "config-list"]
        self.assertEqual(len(lists), 1)
        self.assertNotIn("~/.pi/agent/yolo-patched/pi-automode", lists[0]["add"])
        autonomy = [c for c in contributions if c.get("kind") == "autonomy"]
        self.assertEqual(len(autonomy), 1)
        self.assertEqual(
            autonomy[0].get("guarded", {}).get("lists"),
            [{
                "surface": "pi/settings",
                "path": "/packages",
                "add": ["~/.pi/agent/yolo-patched/pi-automode"],
            }],
        )
        self.assertNotIn("autonomous", autonomy[0])
        files = [c for c in contributions if c.get("kind") == "files"]
        self.assertIn(".pi/agent/yolo-patched/pi-automode", [c.get("into") for c in files])


if __name__ == "__main__":
    unittest.main()
