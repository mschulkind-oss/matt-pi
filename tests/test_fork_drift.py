#!/usr/bin/env python3
"""Tests for tools/fork-drift.py against local git upstreams."""
from __future__ import annotations

import json
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "tools" / "fork-drift.py"


def git(repo: Path, *args: str) -> str:
    proc = subprocess.run(
        [
            "git", "-C", str(repo),
            "-c", "user.name=Test", "-c", "user.email=test@example.com",
            *args,
        ],
        check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    return proc.stdout.strip()


def make_upstream(base_dir: Path, *, default_branch: str = "main") -> tuple[Path, str, str]:
    repo = base_dir / "upstream"
    repo.mkdir()
    git(repo, "init", "-q", "-b", default_branch)
    (repo / "shared.txt").write_text("upstream line one\n")
    (repo / "keep.txt").write_text("keep\n")
    git(repo, "add", ".")
    git(repo, "commit", "-q", "-m", "base")
    base = git(repo, "rev-parse", "HEAD")
    git(repo, "tag", "v1.0.0")
    (repo / "shared.txt").write_text("upstream line updated\n")
    (repo / "new-upstream.txt").write_text("arrived upstream\n")
    git(repo, "add", ".")
    git(repo, "commit", "-q", "-m", "release 1.1.0")
    target = git(repo, "rev-parse", "HEAD")
    git(repo, "tag", "v1.1.0")
    return repo, base, target


def write_product(
    root: Path,
    repo: Path,
    base: str,
    *,
    follow: str = "",
    conflict: bool = False,
    source_ref: str | None = "main",
) -> None:
    (root / "forks" / "demo").mkdir(parents=True)
    (root / "yolo-packs" / "demo").mkdir(parents=True)
    (root / "yolo-packs" / "fork-pins").mkdir(parents=True)
    (root / "forks" / "demo" / "shared.txt").write_text(
        "fork changed this line\n" if conflict else "upstream line one\n"
    )
    (root / "forks" / "demo" / "keep.txt").write_text("keep\n")
    (root / "forks" / "demo" / "fork-only.txt").write_text("fork feature\n")
    manifest = {
        "forks": [{
            "name": "demo",
            "tree_commit": "1" * 40,
            "upstream": "git@github.com:mschulkind-oss/matt-pi",
            "upstream_base": base,
            "files": 3,
            "history_included": False,
        }]
    }
    (root / "forks" / "fork-snapshots.manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    (root / "yolo-packs" / "fork-pins" / "demo").write_text(
        f"{'1' * 40}\ngit@github.com:mschulkind-oss/matt-pi\n{base}\n"
    )
    source = f"git+file://{repo}" + (f"?ref={source_ref}" if source_ref else "")
    contrib = {
        "kind": "files",
        "into": ".pi/agent/yolo-patched/demo",
        "source": source,
        "patch_branch": "git+ssh://git@github.com/mschulkind-oss/matt-pi?ref=patch/demo",
    }
    if follow:
        contrib["follow"] = follow
    (root / "yolo-packs" / "demo" / "pack.json").write_text(
        json.dumps({"name": "demo", "contributes": [contrib]}, indent=2) + "\n"
    )


def run_cli(root: Path, scratch: Path, *args: str) -> tuple[int, dict]:
    proc = subprocess.run(
        ["python3", str(SCRIPT), *args, "--root", str(root), "--scratch-dir", str(scratch), "--json"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    return proc.returncode, json.loads(proc.stdout)


class ForkDriftTest(unittest.TestCase):
    def test_current_release_reports_current(self):
        with tempfile.TemporaryDirectory() as tmp:
            base_dir = Path(tmp)
            repo, _base, target = make_upstream(base_dir)
            root = base_dir / "product"
            write_product(root, repo, target)
            rc, report = run_cli(root, base_dir / "scratch", "check")
            self.assertEqual(rc, 0)
            self.assertEqual(report["forks"][0]["status"], "current")
            self.assertEqual(report["forks"][0]["target"], target)

    def test_clean_drift_updates_snapshot_manifest_and_pin(self):
        with tempfile.TemporaryDirectory() as tmp:
            base_dir = Path(tmp)
            repo, base, target = make_upstream(base_dir)
            root = base_dir / "product"
            write_product(root, repo, base)
            rc, report = run_cli(root, base_dir / "scratch", "check")
            self.assertEqual(rc, 0)
            self.assertEqual(report["forks"][0]["status"], "drift-clean")
            # check is read-only
            self.assertEqual(
                json.loads((root / "forks" / "fork-snapshots.manifest.json").read_text())["forks"][0]["upstream_base"],
                base,
            )
            rc, report = run_cli(root, base_dir / "scratch", "update", "--apply")
            self.assertEqual(rc, 0)
            item = report["forks"][0]
            self.assertEqual(item["status"], "updated")
            self.assertEqual(item["upstream_base"], target)
            self.assertTrue((root / "forks" / "demo" / "new-upstream.txt").exists())
            self.assertEqual((root / "forks" / "demo" / "fork-only.txt").read_text(), "fork feature\n")
            manifest = json.loads((root / "forks" / "fork-snapshots.manifest.json").read_text())
            self.assertEqual(manifest["forks"][0]["upstream_base"], target)
            self.assertRegex(manifest["forks"][0]["tree_commit"], r"^[0-9a-f]{40}$")
            pin = (root / "yolo-packs" / "fork-pins" / "demo").read_text().splitlines()
            self.assertEqual(pin[0], manifest["forks"][0]["tree_commit"])
            self.assertEqual(pin[2], target)

    def test_conflicting_drift_reports_conflict_without_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            base_dir = Path(tmp)
            repo, base, _target = make_upstream(base_dir)
            root = base_dir / "product"
            write_product(root, repo, base, conflict=True)
            before = (root / "forks" / "fork-snapshots.manifest.json").read_text()
            rc, report = run_cli(root, base_dir / "scratch", "update", "--apply")
            self.assertEqual(rc, 1)
            item = report["forks"][0]
            self.assertEqual(item["status"], "conflict")
            self.assertIn("shared.txt", item["conflict_files"])
            self.assertEqual((root / "forks" / "fork-snapshots.manifest.json").read_text(), before)
            self.assertFalse((root / "forks" / "demo" / "new-upstream.txt").exists())

    def test_follow_head_advances_to_untagged_branch_tip(self):
        with tempfile.TemporaryDirectory() as tmp:
            base_dir = Path(tmp)
            repo, base, _target = make_upstream(base_dir)
            head = git(repo, "rev-parse", "HEAD")
            root = base_dir / "product"
            write_product(root, repo, base, follow="head")
            rc, report = run_cli(root, base_dir / "scratch", "update", "--apply")
            self.assertEqual(rc, 0)
            item = report["forks"][0]
            self.assertEqual(item["status"], "updated")
            self.assertEqual(item["upstream_base"], head)
            self.assertEqual(item["target_kind"], "head")

    def test_omitted_ref_detects_remote_default_branch(self):
        with tempfile.TemporaryDirectory() as tmp:
            base_dir = Path(tmp)
            repo, _base, target = make_upstream(base_dir, default_branch="master")
            root = base_dir / "product"
            write_product(root, repo, target, source_ref=None)
            rc, report = run_cli(root, base_dir / "scratch", "check")
            self.assertEqual(rc, 0, report)
            self.assertEqual(report["forks"][0]["status"], "current")
            self.assertEqual(report["forks"][0]["branch"], "master")
            self.assertEqual(report["forks"][0]["target"], target)


if __name__ == "__main__":
    unittest.main()
