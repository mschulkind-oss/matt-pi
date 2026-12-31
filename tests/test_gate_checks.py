#!/usr/bin/env python3
"""Tests for scoped tillr gate check definitions and runner scripts."""
import json
import os
import pathlib
import stat
import subprocess
import tempfile
import unittest


ROOT = pathlib.Path(__file__).resolve().parent.parent


class PiForkTypecheckGateTest(unittest.TestCase):
    def test_gate_check_json_matches_contract(self) -> None:
        check_path = ROOT / "tools" / "gate" / "checks" / "pi-fork-typecheck.json"
        self.assertTrue(check_path.is_file())
        data = json.loads(check_path.read_text())
        self.assertEqual(data["id"], "pi-fork-typecheck")
        self.assertEqual(data["scope"], "tree")
        self.assertEqual(data["tier"], "heavy")
        self.assertEqual(data["timeout_ms"], 180000)
        self.assertEqual(data["reads"], ["forks/pi/", "tools/gate/pi-fork-typecheck.sh"])
        self.assertEqual(data["command"], ["bash", "tools/gate/pi-fork-typecheck.sh"])

    def test_script_is_executable(self) -> None:
        script = ROOT / "tools" / "gate" / "pi-fork-typecheck.sh"
        self.assertTrue(script.is_file())
        self.assertTrue(os.access(script, os.X_OK))

    def test_script_installs_hydrates_and_runs_tsc(self) -> None:
        script = ROOT / "tools" / "gate" / "pi-fork-typecheck.sh"
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = pathlib.Path(tmp)
            fake_pi = tmp_path / "forks" / "pi"
            (fake_pi / "packages" / "ai" / "src" / "providers").mkdir(parents=True)
            (fake_pi / "packages" / "coding-agent").mkdir(parents=True)

            ai_data = tmp_path / "pi-ai-data"
            ai_data.mkdir()
            (ai_data / "anthropic.json").write_text('{"models": []}\n')
            (ai_data / ".manifest.json").write_text('{"generatedAt": "2026-01-01T00:00:00Z"}\n')

            bin_dir = tmp_path / "bin"
            bin_dir.mkdir()
            npm_log = tmp_path / "npm.log"
            tsc_log = tmp_path / "tsc.log"

            fake_npm = bin_dir / "npm"
            fake_npm.write_text(
                "#!/usr/bin/env bash\n"
                "set -euo pipefail\n"
                f"echo \"$PWD|$*\" >> {json.dumps(str(npm_log))}\n"
                "mkdir -p node_modules/.bin\n"
                "cat > node_modules/.bin/tsc <<'EOF'\n"
                "#!/usr/bin/env bash\n"
                f"echo \"$PWD|$*\" >> {json.dumps(str(tsc_log))}\n"
                "EOF\n"
                "chmod +x node_modules/.bin/tsc\n"
            )
            fake_npm.chmod(fake_npm.stat().st_mode | stat.S_IXUSR)

            env = os.environ.copy()
            env["PATH"] = f"{bin_dir}:{env['PATH']}"
            env["PI_FORK_DIR"] = str(fake_pi)
            env["PI_AI_DATA_DIR"] = str(ai_data)

            res = subprocess.run(
                ["bash", str(script)],
                cwd=ROOT,
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(
                npm_log.read_text().strip(),
                f"{fake_pi}|ci --offline --ignore-scripts --no-audit --no-fund",
            )
            self.assertTrue((fake_pi / "packages" / "ai" / "src" / "providers" / "data" / "anthropic.json").is_file())
            self.assertTrue((fake_pi / "packages" / "ai" / "src" / "providers" / "data" / ".manifest.json").is_file())
            self.assertEqual(
                tsc_log.read_text().strip(),
                f"{fake_pi / 'packages' / 'coding-agent'}|--noEmit",
            )

            # Second run should skip npm ci when tsc and data are already present.
            npm_log.unlink()
            res2 = subprocess.run(
                ["bash", str(script)],
                cwd=ROOT,
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res2.returncode, 0, res2.stderr)
            self.assertFalse(npm_log.exists())
            self.assertEqual(len(tsc_log.read_text().splitlines()), 2)

    def test_gate_check_reads_have_no_wildcards(self) -> None:
        checks_dir = ROOT / "tools" / "gate" / "checks"
        check_files = sorted(checks_dir.glob("*.json"))
        self.assertTrue(check_files)
        for check_path in check_files:
            data = json.loads(check_path.read_text())
            for entry in data.get("reads", []):
                self.assertNotIn("*", entry, f"{check_path.name} reads has wildcard: {entry}")
                self.assertNotIn("?", entry, f"{check_path.name} reads has wildcard: {entry}")

    def test_forks_meta_tests_reads_exclude_unrelated_test_dirs(self) -> None:
        meta_path = ROOT / "tools" / "gate" / "checks" / "forks-meta-tests.json"
        meta = json.loads(meta_path.read_text())
        meta_reads = set(meta.get("reads", []))
        self.assertEqual(meta["tier"], "fast")
        self.assertNotIn("tests/", meta_reads)
        self.assertNotIn("tests/extensions/", meta_reads)
        self.assertIn("tools/fork-quality.json", meta_reads)
        self.assertIn("tools/project-patch-branches.py", meta_reads)
        self.assertIn("tools/gate/pi-fork-typecheck.sh", meta_reads)
        for py_test in sorted((ROOT / "tests").glob("test_*.py")):
            self.assertIn(f"tests/{py_test.name}", meta_reads)

        pi_forks_path = ROOT / "tools" / "gate" / "checks" / "pi-forks-tests.json"
        pi_forks = json.loads(pi_forks_path.read_text())
        pi_forks_reads = set(pi_forks.get("reads", []))
        self.assertEqual(pi_forks["tier"], "heavy")
        self.assertNotIn("tests/", pi_forks_reads)
        self.assertNotIn("tests/extensions/", pi_forks_reads)
        self.assertIn("tools/gate/checks/patch-ref.py", pi_forks_reads)
        self.assertIn("tests/pi-forks/", pi_forks_reads)
        self.assertIn("tests/pi-forks.test.sh", pi_forks_reads)

    def test_tools_tests_reads_include_covered_tools(self) -> None:
        tools_tests_path = ROOT / "tools" / "gate" / "checks" / "tools-tests.json"
        data = json.loads(tools_tests_path.read_text())
        reads = set(data.get("reads", []))
        expected = [
            "tools/storybook/",
            "tools/cached-compaction-backtest.mjs",
            "tools/cached-compaction-probe.mjs",
            "tools/cached-compaction-report.mjs",
            "tools/dev-pi.mjs",
            "tools/native-tui-compare.mjs",
            "tools/native-tui-mutation-check.mjs",
            "tools/native-tui-qa.mjs",
            "tools/sync-fork-upstream.mjs",
        ]
        for entry in expected:
            self.assertIn(entry, reads, f"tools-tests.json reads missing {entry}")

    def test_patch_ref_retains_local_oid_in_mirror(self) -> None:
        patch_ref_script = ROOT / "tools" / "gate" / "checks" / "patch-ref.py"
        with tempfile.TemporaryDirectory() as tmp:
            repo = pathlib.Path(tmp) / "repo"
            repo.mkdir()
            subprocess.run(["git", "init", "-b", "main"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=repo, check=True, capture_output=True)
            (repo / "README.md").write_text("hello\n", encoding="utf-8")
            subprocess.run(["git", "add", "README.md"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "commit", "-m", "init"], cwd=repo, check=True, capture_output=True)
            oid = subprocess.run(
                ["git", "rev-parse", "HEAD"], cwd=repo, check=True, capture_output=True, text=True
            ).stdout.strip()
            subprocess.run(["git", "update-ref", "refs/heads/patch/pi", oid], cwd=repo, check=True, capture_output=True)

            env = os.environ.copy()
            env["FORK_INPUT_ROOT"] = str(repo)
            env.pop("PI_FORKS_ROOT", None)
            res = subprocess.run(
                ["python3", str(patch_ref_script), "patch/pi"],
                cwd=ROOT,
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(res.stdout.strip(), f"patch/pi {oid}")

            mirror = repo / ".git" / "forks" / "mirrors" / "pi.git"
            self.assertTrue((mirror / "HEAD").exists(), "mirror bare repo was not initialized")
            retained = subprocess.run(
                ["git", "-C", str(mirror), "rev-parse", "--verify", f"refs/fork-inputs/{oid}"],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(retained.returncode, 0, retained.stderr)
            self.assertEqual(retained.stdout.strip(), oid)


if __name__ == "__main__":
    unittest.main()
