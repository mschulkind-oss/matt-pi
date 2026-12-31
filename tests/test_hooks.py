#!/usr/bin/env python3
"""Tests for the tracked pre-push and pull hooks."""

from __future__ import annotations

import importlib.machinery
import importlib.util
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
PRE_PUSH = ROOT / "hooks" / "pre-push"


def load_pre_push():
    loader = importlib.machinery.SourceFileLoader("pre_push_hook", str(PRE_PUSH))
    spec = importlib.util.spec_from_loader("pre_push_hook", loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


def git(cwd: pathlib.Path, *args: str) -> str:
    proc = subprocess.run(["git", "-C", str(cwd), *args], text=True, capture_output=True)
    if proc.returncode != 0:
        raise AssertionError(f"git {' '.join(args)} failed: {proc.stderr}")
    return proc.stdout.strip()


def init_repo(path: pathlib.Path) -> None:
    subprocess.run(["git", "init", "-q", "-b", "main", str(path)], check=True)
    git(path, "config", "user.name", "Hook Test")
    git(path, "config", "user.email", "hook-test@example.invalid")


class PrePushTest(unittest.TestCase):
    def test_strip_json_comments_preserves_strings_and_handles_both_styles(self):
        hook = load_pre_push()
        text = '''{
          // line comment
          "url": "https://example.test/a//b",
          /* block
             comment */
          "escaped": "\\"//still a string\\""
        }'''
        stripped = hook.strip_json_comments(text)
        data = json.loads(stripped)
        self.assertEqual(data["url"], "https://example.test/a//b")
        self.assertEqual(data["escaped"], '"//still a string"')
        self.assertIn("\n", stripped)

    def test_pre_push_skips_publisher_when_only_main_is_pushed(self):
        with tempfile.TemporaryDirectory() as raw:
            repo = pathlib.Path(raw)
            init_repo(repo)
            (repo / "hooks").mkdir()
            (repo / "bin").mkdir()
            shutil.copy2(PRE_PUSH, repo / "hooks" / "pre-push")
            log = repo / "calls.jsonl"
            stub = repo / "bin" / "patch-branches-publish"
            stub.write_text(
                "import json, os, sys\n"
                "with open(os.environ['HOOK_TEST_LOG'], 'a') as f:\n"
                "    f.write(json.dumps(sys.argv[1:]) + '\\n')\n"
            )
            env = dict(os.environ, HOOK_TEST_LOG=str(log))
            stdin = "refs/heads/main " + "a" * 40 + " refs/heads/main " + "b" * 40 + "\n"
            proc = subprocess.run(
                [sys.executable, str(repo / "hooks" / "pre-push"), "origin", "ssh://example/repo"],
                cwd=repo, env=env, input=stdin, text=True, capture_output=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertFalse(log.exists())

    def test_pre_push_checks_direct_patch_updates_without_auto_publishing(self):
        with tempfile.TemporaryDirectory() as raw:
            repo = pathlib.Path(raw)
            init_repo(repo)
            (repo / "hooks").mkdir()
            (repo / "bin").mkdir()
            shutil.copy2(PRE_PUSH, repo / "hooks" / "pre-push")
            log = repo / "calls.jsonl"
            stub = repo / "bin" / "patch-branches-publish"
            stub.write_text(
                "import json, os, sys\n"
                "with open(os.environ['HOOK_TEST_LOG'], 'a') as f:\n"
                "    f.write(json.dumps(sys.argv[1:]) + '\\n')\n"
            )
            env = dict(os.environ, HOOK_TEST_LOG=str(log))
            stdin = (
                "refs/heads/main " + "a" * 40 + " refs/heads/main " + "b" * 40 + "\n"
                "refs/heads/patch/demo " + "c" * 40 + " refs/heads/patch/demo " + "d" * 40 + "\n"
            )
            proc = subprocess.run(
                [sys.executable, str(repo / "hooks" / "pre-push"), "origin", "ssh://example/repo"],
                cwd=repo, env=env, input=stdin, text=True, capture_output=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            calls = [json.loads(line) for line in log.read_text().splitlines()]
            self.assertEqual(len(calls), 1)
            self.assertIn("--check-only", calls[0])
            self.assertEqual(calls[0][calls[0].index("--remote") + 1], "origin")
            self.assertEqual(
                calls[0][3:7],
                ["--outgoing", "refs/heads/patch/demo", "d" * 40, "c" * 40],
            )

    def test_pre_push_stops_when_guard_refuses(self):
        with tempfile.TemporaryDirectory() as raw:
            repo = pathlib.Path(raw)
            init_repo(repo)
            (repo / "hooks").mkdir()
            (repo / "bin").mkdir()
            shutil.copy2(PRE_PUSH, repo / "hooks" / "pre-push")
            log = repo / "calls.jsonl"
            stub = repo / "bin" / "patch-branches-publish"
            stub.write_text(
                "import json, os, sys\n"
                "with open(os.environ['HOOK_TEST_LOG'], 'a') as f: f.write(json.dumps(sys.argv[1:]) + '\\n')\n"
                "if '--check-only' in sys.argv:\n"
                "    print('patch/demo REFUSED rewrite')\n"
                "    sys.exit(1)\n"
            )
            env = dict(os.environ, HOOK_TEST_LOG=str(log))
            stdin = "refs/heads/patch/demo " + "a" * 40 + " refs/heads/patch/demo " + "b" * 40 + "\n"
            proc = subprocess.run(
                [sys.executable, str(repo / "hooks" / "pre-push"), "origin", "ssh://example/repo"],
                cwd=repo, env=env, input=stdin, text=True, capture_output=True,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertEqual(len(log.read_text().splitlines()), 1)
            self.assertIn("REFUSED", proc.stderr)

    def test_pre_push_ignores_active_env_bypass_and_forwards_lease_fd(self):
        with tempfile.TemporaryDirectory() as raw:
            repo = pathlib.Path(raw)
            init_repo(repo)
            (repo / "hooks").mkdir()
            (repo / "bin").mkdir()
            shutil.copy2(PRE_PUSH, repo / "hooks" / "pre-push")
            log = repo / "calls.jsonl"
            stub = repo / "bin" / "patch-branches-publish"
            stub.write_text(
                "import json, os, sys\n"
                "fd = int(os.environ['PI_FORKS_PUSH_GUARD_LEASES_FD'])\n"
                "payload = os.pread(fd, 4096, 0).decode()\n"
                "with open(os.environ['HOOK_TEST_LOG'], 'a') as f:\n"
                "    f.write(json.dumps({'argv': sys.argv[1:], 'lease': json.loads(payload)}) + '\\n')\n"
            )
            with tempfile.TemporaryFile() as lease:
                lease.write(json.dumps({"remote": "origin", "updates": []}).encode())
                lease.flush()
                env = dict(
                    os.environ,
                    HOOK_TEST_LOG=str(log),
                    PI_FORKS_PUSH_GUARD_ACTIVE="1",
                    PI_FORKS_PUSH_GUARD_LEASES_FD=str(lease.fileno()),
                )
                stdin = "refs/heads/patch/demo " + "a" * 40 + " refs/heads/patch/demo " + "b" * 40 + "\n"
                proc = subprocess.run(
                    [sys.executable, str(repo / "hooks" / "pre-push"), "origin", "ssh://example/repo"],
                    cwd=repo, env=env, input=stdin, text=True, capture_output=True,
                    pass_fds=(lease.fileno(),),
                )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            calls = [json.loads(line) for line in log.read_text().splitlines()]
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0]["lease"], {"remote": "origin", "updates": []})

    def test_pre_push_checks_non_patch_local_ref_pushed_to_patch_remote(self):
        with tempfile.TemporaryDirectory() as raw:
            repo = pathlib.Path(raw)
            init_repo(repo)
            (repo / "hooks").mkdir()
            (repo / "bin").mkdir()
            shutil.copy2(PRE_PUSH, repo / "hooks" / "pre-push")
            log = repo / "calls.jsonl"
            stub = repo / "bin" / "patch-branches-publish"
            stub.write_text(
                "import json, os, sys\n"
                "with open(os.environ['HOOK_TEST_LOG'], 'a') as f:\n"
                "    f.write(json.dumps(sys.argv[1:]) + '\\n')\n"
            )
            env = dict(os.environ, HOOK_TEST_LOG=str(log))
            stdin = "refs/heads/main " + "a" * 40 + " refs/heads/patch/demo " + "b" * 40 + "\n"
            proc = subprocess.run(
                [sys.executable, str(repo / "hooks" / "pre-push"), "origin", "ssh://example/repo"],
                cwd=repo, env=env, input=stdin, text=True, capture_output=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            calls = [json.loads(line) for line in log.read_text().splitlines()]
            self.assertEqual(len(calls), 1)
            self.assertEqual(
                calls[0][3:7],
                ["--outgoing", "refs/heads/patch/demo", "b" * 40, "a" * 40],
            )

    def test_pre_push_workflow_notice_prints_publish_command(self):
        with tempfile.TemporaryDirectory() as raw:
            repo = pathlib.Path(raw)
            init_repo(repo)
            (repo / "hooks").mkdir()
            (repo / "bin").mkdir()
            shutil.copy2(PRE_PUSH, repo / "hooks" / "pre-push")
            wf = repo / "forks" / "demo" / ".github" / "workflows" / "ci.yml"
            wf.parent.mkdir(parents=True)
            wf.write_text("name: CI\n")
            git(repo, "add", ".")
            git(repo, "commit", "-qm", "base")
            old_oid = git(repo, "rev-parse", "HEAD")
            wf.write_text("name: CI v2\n")
            git(repo, "commit", "-qam", "update workflow")
            new_oid = git(repo, "rev-parse", "HEAD")
            stdin = f"refs/heads/main {new_oid} refs/heads/main {old_oid}\n"
            proc = subprocess.run(
                [sys.executable, str(repo / "hooks" / "pre-push"), "origin", "ssh://example/repo"],
                cwd=repo, input=stdin, text=True, capture_output=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn("bin/patch-branches-publish --remote origin", proc.stderr)
            self.assertNotIn("git push --force-with-lease", proc.stderr)


class PullHookTest(unittest.TestCase):
    def test_install_sets_hooks_path(self):
        with tempfile.TemporaryDirectory() as raw:
            repo = pathlib.Path(raw)
            init_repo(repo)
            proc = subprocess.run(
                [str(ROOT / "hooks" / "install")], cwd=repo, text=True, capture_output=True
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(git(repo, "config", "--get", "core.hooksPath"), "hooks")

    def test_post_merge_tracks_remote_patch_branches_including_force_updates(self):
        with tempfile.TemporaryDirectory() as raw:
            base = pathlib.Path(raw)
            seed = base / "seed"
            remote = base / "remote.git"
            clone = base / "clone"
            init_repo(seed)
            (seed / "file.txt").write_text("base\n")
            git(seed, "add", "file.txt")
            git(seed, "commit", "-qm", "base")
            git(seed, "switch", "-q", "-c", "patch/demo")
            (seed / "file.txt").write_text("base\npatch\n")
            git(seed, "commit", "-qam", "patch")
            git(seed, "switch", "-q", "main")
            subprocess.run(["git", "clone", "-q", "--bare", str(seed), str(remote)], check=True)
            subprocess.run(["git", "clone", "-q", str(remote), str(clone)], check=True)
            git(clone, "config", "user.name", "Hook Test")
            git(clone, "config", "user.email", "hook-test@example.invalid")
            (clone / "hooks").mkdir()
            shutil.copy2(ROOT / "hooks" / "post-merge", clone / "hooks" / "post-merge")

            def run_hook():
                return subprocess.run(
                    [sys.executable, str(clone / "hooks" / "post-merge")],
                    cwd=clone, text=True, capture_output=True,
                )

            remote_tip = git(seed, "rev-parse", "patch/demo")
            proc = run_hook()
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(git(clone, "rev-parse", "refs/heads/patch/demo"), remote_tip)

            # A new upstream patch commit fast-forwards the local branch.
            git(seed, "switch", "-q", "patch/demo")
            (seed / "file.txt").write_text("base\npatch\nmore\n")
            git(seed, "commit", "-qam", "more patch")
            git(seed, "push", "-q", str(remote), "patch/demo")
            newer = git(seed, "rev-parse", "patch/demo")
            proc = run_hook()
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(git(clone, "rev-parse", "refs/heads/patch/demo"), newer)

            # A force-updated remote projection updates local patch/demo when not checked out.
            git(clone, "switch", "-q", "patch/demo")
            (clone / "file.txt").write_text("base\npatch\nlocal\n")
            git(clone, "commit", "-qam", "local")
            local_tip = git(clone, "rev-parse", "refs/heads/patch/demo")
            git(clone, "switch", "-q", "main")
            (seed / "file.txt").write_text("base\npatch\nupstream\n")
            git(seed, "commit", "-qam", "upstream")
            git(seed, "push", "-q", str(remote), "patch/demo")
            upstream_tip = git(seed, "rev-parse", "patch/demo")
            proc = run_hook()
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(git(clone, "rev-parse", "refs/heads/patch/demo"), upstream_tip)
            self.assertIn("synced patch/demo", proc.stderr)

            # When patch/demo is checked out locally, leave it unchanged with a note.
            git(clone, "switch", "-q", "patch/demo")
            (seed / "file.txt").write_text("base\npatch\nupstream2\n")
            git(seed, "commit", "-qam", "upstream2")
            git(seed, "push", "-q", str(remote), "patch/demo")
            proc = run_hook()
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(git(clone, "rev-parse", "refs/heads/patch/demo"), upstream_tip)
            self.assertIn("checked out locally, left unchanged", proc.stderr)

            # When patch/demo is checked out in a linked worktree, leave it unchanged too.
            git(clone, "switch", "-q", "main")
            linked = base / "linked-wt"
            git(clone, "worktree", "add", "-q", str(linked), "patch/demo")
            (seed / "file.txt").write_text("base\npatch\nupstream3\n")
            git(seed, "commit", "-qam", "upstream3")
            git(seed, "push", "-q", str(remote), "patch/demo")
            proc = run_hook()
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(git(clone, "rev-parse", "refs/heads/patch/demo"), upstream_tip)
            self.assertIn("checked out locally, left unchanged", proc.stderr)


class PatchBranchesPublishTest(unittest.TestCase):
    def _load_publisher(self, repo: pathlib.Path):
        pub_path = repo / "bin" / "patch-branches-publish"
        loader = importlib.machinery.SourceFileLoader("patch_branches_publish_test", str(pub_path))
        spec = importlib.util.spec_from_loader("patch_branches_publish_test", loader)
        module = importlib.util.module_from_spec(spec)
        loader.exec_module(module)
        return module

    def test_locators_includes_root_pack_json_and_matching_url_locators(self):
        with tempfile.TemporaryDirectory() as raw:
            repo = pathlib.Path(raw)
            init_repo(repo)
            git(repo, "remote", "add", "origin", "git@github.com:mschulkind-oss/matt-pi.git")
            (repo / "hooks").mkdir()
            shutil.copy2(PRE_PUSH, repo / "hooks" / "pre-push")
            (repo / "bin").mkdir()
            shutil.copy2(ROOT / "bin" / "patch-branches-publish", repo / "bin" / "patch-branches-publish")
            (repo / "pack.json").write_text(json.dumps({
                "contributes": [
                    {"patch_branch": "git+ssh://git@github.com/mschulkind-oss/matt-pi?ref=patch/pi"},
                    {"patch_branch": "git+https://github.com/other/repo?ref=patch/external"},
                ]
            }))
            (repo / "yolo-packs" / "demo").mkdir(parents=True)
            (repo / "yolo-packs" / "demo" / "pack.json").write_text(json.dumps({
                "contributes": [
                    {"patch_branch": "../..?ref=patch/local"},
                ]
            }))
            pub = self._load_publisher(repo)
            found = pub.locators("origin")
            self.assertEqual(
                found,
                [
                    ("pack.json", "patch/pi"),
                    ("yolo-packs/demo/pack.json", "patch/local"),
                ],
            )

    def test_remote_oids_raises_on_ls_remote_error(self):
        with tempfile.TemporaryDirectory() as raw:
            repo = pathlib.Path(raw)
            init_repo(repo)
            (repo / "bin").mkdir()
            shutil.copy2(ROOT / "bin" / "patch-branches-publish", repo / "bin" / "patch-branches-publish")
            pub = self._load_publisher(repo)
            with self.assertRaises(RuntimeError):
                pub.remote_oids("nonexistent-remote", ["patch/demo"])


if __name__ == "__main__":
    unittest.main()
