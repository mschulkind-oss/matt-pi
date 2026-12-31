import importlib.util
import json
import pathlib
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "tools" / "project-patch-branches.py"


def run(cmd: list[str], cwd: pathlib.Path) -> str:
    res = subprocess.run(cmd, cwd=cwd, text=True, capture_output=True, check=True)
    return res.stdout.strip()


def init_git(path: pathlib.Path) -> None:
    run(["git", "init", "-b", "main"], path)
    run(["git", "config", "user.name", "Test"], path)
    run(["git", "config", "user.email", "test@example.com"], path)


class ProjectPatchBranchesTest(unittest.TestCase):
    def test_detects_drift_projects_exact_tree_and_is_idempotent(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = pathlib.Path(tmp)
            upstream = base / "upstream"
            origin = base / "origin.git"
            repo = base / "repo"
            upstream.mkdir()
            origin.mkdir()
            repo.mkdir()

            # 1. Create fake upstream commit.
            init_git(upstream)
            (upstream / "hello.txt").write_text("upstream v1\n", encoding="utf-8")
            run(["git", "add", "."], upstream)
            run(["git", "commit", "-m", "upstream v1"], upstream)
            upstream_base = run(["git", "rev-parse", "HEAD"], upstream)

            # 2. Create bare origin.
            run(["git", "init", "--bare", "-b", "main"], origin)

            # 3. Create main repo with forks/demo and manifest.
            init_git(repo)
            run(["git", "remote", "add", "origin", str(origin)], repo)
            run(["git", "fetch", str(upstream), upstream_base], repo)

            (repo / "forks" / "demo").mkdir(parents=True)
            (repo / "forks" / "demo" / "hello.txt").write_text("fork v1\n", encoding="utf-8")
            (repo / "forks" / "fork-snapshots.manifest.json").write_text(
                json.dumps(
                    {
                        "schema": 1,
                        "forks": [
                            {
                                "name": "demo",
                                "upstream_base": upstream_base,
                            }
                        ],
                    },
                    indent=2,
                )
                + "\n",
                encoding="utf-8",
            )
            run(["git", "add", "."], repo)
            run(["git", "commit", "-m", "initial fork"], repo)
            run(["git", "push", "-u", "origin", "main"], repo)

            # Check mode reports stale (missing branch) and exits 1.
            check_res = subprocess.run(
                ["python3", str(SCRIPT), "--root", str(repo), "--json"],
                text=True,
                capture_output=True,
            )
            self.assertEqual(check_res.returncode, 1)
            data = json.loads(check_res.stdout)
            self.assertEqual(data["results"][0]["status"], "stale")
            self.assertEqual(data["results"][0]["reason"], "missing-branch")

            # Apply + push projects patch/demo onto upstream_base with exact tree.
            proj_res = subprocess.run(
                ["python3", str(SCRIPT), "--root", str(repo), "--apply", "--push", "--json"],
                text=True,
                capture_output=True,
                check=True,
            )
            proj_data = json.loads(proj_res.stdout)
            self.assertEqual(proj_data["results"][0]["status"], "projected")
            self.assertTrue(proj_data["results"][0]["pushed"])

            run(["git", "fetch", "origin", "refs/heads/patch/*:refs/remotes/origin/patch/*"], repo)
            patch_tree = run(["git", "rev-parse", "origin/patch/demo^{tree}"], repo)
            main_fork_tree = run(["git", "rev-parse", "HEAD:forks/demo"], repo)
            patch_parent = run(["git", "rev-parse", "origin/patch/demo^"], repo)
            self.assertEqual(patch_tree, main_fork_tree)
            self.assertEqual(patch_parent, upstream_base)

            # Re-running check is now clean (exit 0, up-to-date).
            check_ok = subprocess.run(
                ["python3", str(SCRIPT), "--root", str(repo), "--json"],
                text=True,
                capture_output=True,
            )
            self.assertEqual(check_ok.returncode, 0)
            self.assertEqual(json.loads(check_ok.stdout)["results"][0]["status"], "up-to-date")

            # Editing forks/demo triggers tree-drift and re-projects cleanly.
            (repo / "forks" / "demo" / "hello.txt").write_text("fork v2\n", encoding="utf-8")
            run(["git", "add", "."], repo)
            run(["git", "commit", "-m", "update fork"], repo)

            check_drift = subprocess.run(
                ["python3", str(SCRIPT), "--root", str(repo), "--json"],
                text=True,
                capture_output=True,
            )
            self.assertEqual(check_drift.returncode, 1)
            self.assertEqual(json.loads(check_drift.stdout)["results"][0]["reason"], "tree-drift")

            subprocess.run(
                ["python3", str(SCRIPT), "--root", str(repo), "--apply", "--push"],
                text=True,
                capture_output=True,
                check=True,
            )
            run(["git", "fetch", "origin", "refs/heads/patch/*:refs/remotes/origin/patch/*"], repo)
            self.assertEqual(
                run(["git", "rev-parse", "origin/patch/demo^{tree}"], repo),
                run(["git", "rev-parse", "HEAD:forks/demo"], repo),
            )

    def test_push_uses_force_without_remote_tip_and_lease_with_remote_tip(self) -> None:
        from unittest import mock

        spec = importlib.util.spec_from_file_location("project_patch_branches", SCRIPT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)

        with tempfile.TemporaryDirectory() as tmp:
            base = pathlib.Path(tmp)
            upstream = base / "upstream"
            repo = base / "repo"
            upstream.mkdir()
            repo.mkdir()

            init_git(upstream)
            (upstream / "hello.txt").write_text("upstream v1\n", encoding="utf-8")
            run(["git", "add", "."], upstream)
            run(["git", "commit", "-m", "upstream v1"], upstream)
            upstream_base = run(["git", "rev-parse", "HEAD"], upstream)

            init_git(repo)
            run(["git", "fetch", str(upstream), upstream_base], repo)
            (repo / "forks" / "demo").mkdir(parents=True)
            (repo / "forks" / "demo" / "hello.txt").write_text("fork v1\n", encoding="utf-8")
            run(["git", "add", "."], repo)
            run(["git", "commit", "-m", "initial fork"], repo)

            entry = {"name": "demo", "upstream_base": upstream_base}
            recorded_pushes: list[tuple[str, ...]] = []
            orig_git = module.git

            def spy_git(root_arg, *args, **kwargs):
                if args and args[0] == "push":
                    recorded_pushes.append(args)
                    return subprocess.CompletedProcess(args, 0, "", "")
                return orig_git(root_arg, *args, **kwargs)

            with mock.patch.object(module, "git", side_effect=spy_git):
                res_no_remote = module.project_fork(
                    repo,
                    entry,
                    remote="origin",
                    ref_base="HEAD",
                    upstream_url=None,
                    apply=True,
                    push=True,
                )
            self.assertEqual(res_no_remote["status"], "projected")
            self.assertTrue(res_no_remote["pushed"])
            self.assertEqual(
                recorded_pushes[-1],
                ("push", "--force", "origin", "refs/heads/patch/demo:refs/heads/patch/demo"),
            )

            # Now seed refs/remotes/origin/patch/demo with a distinct remote_tip and drift the fork tree.
            remote_tip = res_no_remote["commit"]
            run(["git", "update-ref", "refs/remotes/origin/patch/demo", remote_tip], repo)
            (repo / "forks" / "demo" / "hello.txt").write_text("fork v2\n", encoding="utf-8")
            run(["git", "add", "."], repo)
            run(["git", "commit", "-m", "update fork"], repo)

            with mock.patch.object(module, "git", side_effect=spy_git):
                res_with_remote = module.project_fork(
                    repo,
                    entry,
                    remote="origin",
                    ref_base="HEAD",
                    upstream_url=None,
                    apply=True,
                    push=True,
                )
            self.assertEqual(res_with_remote["status"], "projected")
            self.assertTrue(res_with_remote["pushed"])
            self.assertEqual(
                recorded_pushes[-1],
                (
                    "push",
                    f"--force-with-lease=patch/demo:{remote_tip}",
                    "origin",
                    "refs/heads/patch/demo:refs/heads/patch/demo",
                ),
            )


if __name__ == "__main__":
    unittest.main()
