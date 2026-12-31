#!/usr/bin/env python3
"""Project main:forks/<name>/ snapshots onto patch/<name> branches.

`main:forks/<name>/` is the single source of truth for all product forks.
`patch/<name>` branches are CI-generated projections (one snapshot commit whose
tree is `HEAD:forks/<name>` and whose sole parent is `upstream_base` from
`forks/fork-snapshots.manifest.json`) so yolo-jail's `patch_branch` delivery
can auto-rebase our delta onto new upstream releases without manual branch sync.
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import subprocess
import sys


def git(root: pathlib.Path, *args: str, input_text: str | None = None, check: bool = True) -> subprocess.CompletedProcess[str]:
    res = subprocess.run(
        ["git", "-C", str(root), *args],
        input=input_text,
        text=True,
        capture_output=True,
        check=False,
    )
    if check and res.returncode != 0:
        if res.stderr:
            sys.stderr.write(res.stderr)
        if res.stdout:
            sys.stderr.write(res.stdout)
        raise subprocess.CalledProcessError(res.returncode, res.args, output=res.stdout, stderr=res.stderr)
    return res


def load_manifest(root: pathlib.Path) -> list[dict]:
    manifest = json.loads((root / "forks" / "fork-snapshots.manifest.json").read_text(encoding="utf-8"))
    return manifest["forks"]


def load_upstream_repos(root: pathlib.Path) -> dict[str, str]:
    """Map fork directory name -> upstream GitHub https URL from bin/pi-forks.list."""
    mapping: dict[str, str] = {}
    list_path = root / "bin" / "pi-forks.list"
    if not list_path.exists():
        return mapping
    for raw in list_path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if len(parts) < 2:
            continue
        owner_repo, target = parts[0], parts[1]
        if target.startswith("patch/"):
            name = target.removeprefix("patch/")
            mapping[name] = f"https://github.com/{owner_repo}.git"
    return mapping


def rev_parse(root: pathlib.Path, spec: str) -> str | None:
    res = git(root, "rev-parse", "--verify", "--quiet", spec, check=False)
    return res.stdout.strip() if res.returncode == 0 else None


def commit_parents(root: pathlib.Path, oid: str) -> list[str]:
    res = git(root, "rev-list", "--parents", "-n", "1", oid, check=False)
    if res.returncode != 0:
        return []
    parts = res.stdout.strip().split()
    return parts[1:]


def ensure_upstream_base(root: pathlib.Path, base_oid: str, upstream_url: str | None) -> bool:
    if rev_parse(root, f"{base_oid}^{{commit}}"):
        return True
    if not upstream_url:
        return False
    res = git(root, "fetch", "--no-tags", upstream_url, base_oid, check=False)
    if res.returncode == 0 and rev_parse(root, f"{base_oid}^{{commit}}"):
        return True
    res = git(root, "fetch", "--no-tags", upstream_url, "HEAD", check=False)
    return res.returncode == 0 and bool(rev_parse(root, f"{base_oid}^{{commit}}"))


def project_fork(
    root: pathlib.Path,
    entry: dict,
    *,
    remote: str,
    ref_base: str,
    upstream_url: str | None,
    apply: bool,
    push: bool,
) -> dict:
    name = entry["name"]
    branch = f"patch/{name}"
    remote_ref = f"refs/remotes/{remote}/{branch}"
    local_ref = f"refs/heads/{branch}"
    upstream_base = entry["upstream_base"]

    desired_tree = rev_parse(root, f"{ref_base}:forks/{name}")
    if not desired_tree:
        return {"name": name, "branch": branch, "status": "error", "error": f"missing tree {ref_base}:forks/{name}"}

    remote_tip = rev_parse(root, remote_ref)
    current_tip = remote_tip or rev_parse(root, local_ref)
    current_tree = rev_parse(root, f"{current_tip}^{{tree}}") if current_tip else None
    current_parents = commit_parents(root, current_tip) if current_tip else []

    tree_matches = current_tree == desired_tree
    base_matches = current_parents == [upstream_base]

    if tree_matches and base_matches:
        return {
            "name": name,
            "branch": branch,
            "status": "up-to-date",
            "tree": desired_tree,
            "upstream_base": upstream_base,
            "commit": current_tip,
        }

    reason = (
        "missing-branch"
        if not current_tip
        else "tree-and-base-drift"
        if (not tree_matches and not base_matches)
        else "tree-drift"
        if not tree_matches
        else "base-drift"
    )

    if not apply:
        return {
            "name": name,
            "branch": branch,
            "status": "stale",
            "reason": reason,
            "desired_tree": desired_tree,
            "current_tree": current_tree,
            "upstream_base": upstream_base,
            "current_commit": current_tip,
        }

    if not ensure_upstream_base(root, upstream_base, upstream_url):
        return {
            "name": name,
            "branch": branch,
            "status": "error",
            "error": f"upstream_base commit {upstream_base} not found locally and could not be fetched",
        }

    source_sha = rev_parse(root, ref_base) or ref_base
    msg = (
        f"fork: project {name} snapshot onto {upstream_base[:12]}\n\n"
        f"Projected automatically from main@{source_sha[:12]} (forks/{name}).\n"
    )
    env = os.environ.copy()
    env.setdefault("GIT_AUTHOR_NAME", "matt-pi projection bot")
    env.setdefault("GIT_AUTHOR_EMAIL", "bot@matt-pi.local")
    env.setdefault("GIT_COMMITTER_NAME", env["GIT_AUTHOR_NAME"])
    env.setdefault("GIT_COMMITTER_EMAIL", env["GIT_AUTHOR_EMAIL"])

    commit_res = subprocess.run(
        ["git", "-C", str(root), "commit-tree", desired_tree, "-p", upstream_base, "-m", msg],
        text=True,
        capture_output=True,
        env=env,
        check=True,
    )
    new_commit = commit_res.stdout.strip()
    git(root, "update-ref", local_ref, new_commit)

    pushed = False
    if push:
        push_args = ["push"]
        if remote_tip:
            push_args.append(f"--force-with-lease={branch}:{remote_tip}")
        else:
            push_args.append("--force")
        push_args.extend([remote, f"{local_ref}:refs/heads/{branch}"])
        try:
            git(root, *push_args)
        except subprocess.CalledProcessError as exc:
            combined = f"{exc.stderr or ''}\n{exc.stdout or ''}"
            if "without `workflow` scope" in combined or "without 'workflows' permission" in combined or "create or update workflow" in combined:
                sys.stderr.write(
                    f"\n[project-patch-branches] GitHub rejected pushing {branch} with GITHUB_TOKEN because "
                    f"this update touches .github/workflows/*.\n"
                    f"[project-patch-branches] Push {branch} once over SSH from a developer machine:\n"
                    f"  python3 tools/project-patch-branches.py --apply --fork {name}\n"
                    f"  git push --force-with-lease {remote} refs/heads/{branch}:refs/heads/{branch}\n"
                )
            raise
        pushed = True

    return {
        "name": name,
        "branch": branch,
        "status": "projected",
        "reason": reason,
        "tree": desired_tree,
        "upstream_base": upstream_base,
        "previous_commit": current_tip,
        "commit": new_commit,
        "pushed": pushed,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Check or project main:forks/<name> onto patch/<name> branches.")
    parser.add_argument("--root", type=pathlib.Path, default=pathlib.Path(__file__).resolve().parent.parent)
    parser.add_argument("--remote", default="origin", help="Git remote holding patch/* branches (default: origin)")
    parser.add_argument("--ref", default="HEAD", help="Source ref to project forks/ from (default: HEAD)")
    parser.add_argument("--fork", dest="forks", action="append", help="Limit to one or more fork names")
    parser.add_argument("--apply", action="store_true", help="Create/update local patch/<name> commits")
    parser.add_argument("--push", action="store_true", help="Push projected patch/<name> branches to --remote (implies --apply)")
    parser.add_argument("--json", dest="as_json", action="store_true", help="Emit JSON summary")
    args = parser.parse_args(argv)

    apply = args.apply or args.push
    root = args.root.resolve()
    entries = load_manifest(root)
    upstream_repos = load_upstream_repos(root)

    if args.forks:
        wanted = set(args.forks)
        entries = [e for e in entries if e["name"] in wanted]
        missing = wanted - {e["name"] for e in entries}
        if missing:
            print(f"error: unknown fork(s): {', '.join(sorted(missing))}", file=sys.stderr)
            return 2

    results = [
        project_fork(
            root,
            entry,
            remote=args.remote,
            ref_base=args.ref,
            upstream_url=upstream_repos.get(entry["name"]),
            apply=apply,
            push=args.push,
        )
        for entry in entries
    ]

    if args.as_json:
        print(json.dumps({"results": results}, indent=2))
    else:
        for r in results:
            extra = ""
            if r["status"] == "stale":
                extra = f" ({r['reason']})"
            elif r["status"] == "projected":
                extra = f" ({r['reason']} -> {r['commit'][:10]}{', pushed' if r.get('pushed') else ''})"
            elif r["status"] == "error":
                extra = f" ({r['error']})"
            print(f"{r['status']:11s} {r['branch']}{extra}")

    has_error = any(r["status"] == "error" for r in results)
    has_stale = any(r["status"] == "stale" for r in results)
    if has_error:
        return 1
    if not apply and has_stale:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
