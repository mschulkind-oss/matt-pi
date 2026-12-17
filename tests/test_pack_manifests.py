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

    def test_root_pack_aggregates_the_four_product_packs(self) -> None:
        root_pack = json.loads((ROOT / "pack.json").read_text())
        self.assertEqual(root_pack["name"], "matt-pi")
        fork = json.loads((ROOT / "yolo-packs" / "pi-fork" / "pack.json").read_text())
        self.assertEqual(root_pack.get("launch_computed"), fork.get("launch_computed"))
        self.assertEqual(root_pack["contributes"][0], fork["contributes"][0])

        def normalized(path: Path, prefix: str) -> list[dict]:
            data = json.loads(path.read_text())
            result = []
            for contribution in data["contributes"]:
                item = json.loads(json.dumps(contribution))
                if item.get("kind") == "files":
                    item["from"] = f"{prefix}/{item['from']}" if "from" in item else item.get("from")
                elif item.get("kind") == "program" and "from" in item:
                    item["from"] = f"{prefix}/{item['from']}"
                elif item.get("kind") == "skills":
                    item["from"] = f"{prefix}/skills"
                result.append(item)
            return result

        expected = []
        expected.extend(normalized(ROOT / "yolo-packs" / "pi-profiler" / "pack.json", "yolo-packs/pi-profiler"))
        expected.extend(normalized(ROOT / "yolo-packs" / "pi-native-tui" / "pack.json", "yolo-packs/pi-native-tui"))
        expected.extend(normalized(ROOT / "extensions" / "pack.json", "extensions"))
        expected.extend(json.loads((ROOT / "yolo-packs" / "pi-fork-extensions" / "pack.json").read_text())["contributes"])
        # Remove the pi-fork contribution already checked above and compare the rest.
        actual = root_pack["contributes"][1:]
        self.assertCountEqual(actual, expected)

        for contribution in root_pack["contributes"]:
            if contribution.get("kind") in {"files", "skills"} and "from" in contribution:
                self.assertTrue((ROOT / contribution["from"]).exists(), contribution["from"])
        for bin_name in ("pi-profiler", "pi-native-tui"):
            prog = next(c for c in root_pack["contributes"] if c.get("kind") == "program" and c.get("bin") == bin_name)
            self.assertTrue((ROOT / prog["from"] / "go.mod").is_file())
        skill = ROOT / "yolo-packs" / "pi-profiler" / "skills" / "pi-performance-report" / "SKILL.md"
        self.assertTrue(skill.is_file())


if __name__ == "__main__":
    unittest.main()
