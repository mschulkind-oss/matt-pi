#!/usr/bin/env python3
"""Detect upstream drift for product fork snapshots and optionally rebase clean ones.

The snapshot is treated as the fork delta over its recorded `upstream_base`: the
delta is replayed onto the upstream ref the pack's `follow` rule builds. `check`
is read-only. `update --apply` rewrites cleanly rebased snapshots, manifest
entries, and fork pins; conflicts are reported without changing the tree.
"""
from __future__ import annotations

import argparse
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

DEFAULT_ROOT = Path(__file__).resolve().parent.parent
SEMVER_TAG = re.compile(r"^(?P<prefix>.*?)(?P<major>0|[1-9][0-9]*)\.(?P<minor>0|[1-9][0-9]*)\.(?P<patch>0|[1-9][0-9]*)$")


class DriftError(RuntimeError):
    pass


def run(args: list[str], *, cwd: Path | None = None, check: bool = True, text: bool = True):
    proc = subprocess.run(args, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=text)
    if check and proc.returncode != 0:
        detail = proc.stderr if isinstance(proc.stderr, str) else proc.stderr.decode("utf-8", "replace")
        raise DriftError(f"{' '.join(args)} failed ({proc.returncode}): {detail.strip()}")
    return proc


def strip_json_comments(text: str) -> str:
    out: list[str] = []
    in_string = False
    escaped = False
    line_comment = False
    block_comment = False
    i = 0
    while i < len(text):
        ch = text[i]
        nxt = text[i + 1] if i + 1 < len(text) else ""
        if line_comment:
            if ch in "\r\n":
                line_comment = False
                out.append(ch)
            else:
                out.append(" ")
            i += 1
            continue
        if block_comment:
            if ch == "*" and nxt == "/":
                out.extend("  ")
                i += 2
                block_comment = False
            else:
                out.append(ch if ch in "\r\n" else " ")
                i += 1
            continue
        if in_string:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
            i += 1
            continue
        if ch == '"':
            in_string = True
            out.append(ch)
            i += 1
            continue
        if ch == "/" and nxt == "/":
            out.extend("  ")
            i += 2
            line_comment = True
            continue
        if ch == "/" and nxt == "*":
            out.extend("  ")
            i += 2
            block_comment = True
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def parse_source(source: str) -> tuple[str, str | None]:
    if source.startswith("git+"):
        source = source[4:]
    url, _, query = source.partition("?")
    branch = None
    for pair in query.split("&") if query else []:
        key, _, value = pair.partition("=")
        if key == "ref" and value and not value.startswith("refs/"):
            branch = value
    return url, branch


def load_pack_rules(root: Path) -> dict[str, dict[str, str]]:
    rules: dict[str, dict[str, str]] = {}
    for pack_file in sorted((root / "yolo-packs").glob("*/pack.json")):
        data = json.loads(strip_json_comments(pack_file.read_text()))
        for contrib in data.get("contributes", []):
            patch_branch = contrib.get("patch_branch", "")
            match = re.search(r"[?&]ref=patch/([^&]+)", patch_branch)
            if not match:
                continue
            name = match.group(1)
            url, branch = parse_source(contrib.get("source", ""))
            if not url:
                continue
            rules[name] = {
                "url": url,
                "branch": branch or "",
                "follow": contrib.get("follow", ""),
                "pack": str(pack_file.relative_to(root)),
            }
    return rules


def detect_default_branch(url: str) -> str:
    proc = run(["git", "ls-remote", "--symref", url, "HEAD"], check=False)
    if proc.returncode == 0:
        for line in proc.stdout.splitlines():
            match = re.match(r"^ref:\s+refs/heads/(\S+)\s+HEAD$", line.strip())
            if match:
                return match.group(1)
    return "main"


def load_manifest(root: Path) -> dict:
    return json.loads((root / "forks" / "fork-snapshots.manifest.json").read_text())


def save_manifest(root: Path, manifest: dict) -> None:
    (root / "forks" / "fork-snapshots.manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")


def ensure_cache(cache: Path, url: str, branch: str, base: str) -> None:
    if not (cache / "HEAD").exists():
        cache.parent.mkdir(parents=True, exist_ok=True)
        run(["git", "init", "--bare", str(cache)])
        run(["git", "-C", str(cache), "remote", "add", "origin", url])
    run([
        "git", "-C", str(cache), "fetch", "--filter=blob:none", "--prune", "origin",
        f"+refs/heads/{branch}:refs/remotes/origin/{branch}",
        "+refs/tags/*:refs/tags/*",
    ])
    if run(["git", "-C", str(cache), "cat-file", "-e", f"{base}^{{commit}}"], check=False).returncode != 0:
        run(["git", "-C", str(cache), "fetch", "--filter=blob:none", "origin", base])


def release_version(tag: str, prefix: str | None) -> tuple[int, int, int] | None:
    if prefix:
        if not tag.startswith(prefix):
            return None
        version = tag[len(prefix):]
    else:
        version = tag[1:] if tag.startswith("v") else tag
    version = re.sub(r"\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$", "", version)
    if not re.match(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$", version):
        return None
    major, minor, patch = (int(part) for part in version.split("."))
    return major, minor, patch


def resolve_target(cache: Path, branch: str, follow: str, base: str) -> tuple[str, str, str]:
    branch_ref = f"refs/remotes/origin/{branch}"
    run(["git", "-C", str(cache), "rev-parse", "--verify", f"{branch_ref}^{{commit}}"])
    if follow == "head":
        return run(["git", "-C", str(cache), "rev-parse", branch_ref]).stdout.strip(), "head", branch
    if follow not in ("", "release") and not follow.startswith("release:"):
        raise DriftError(f"unsupported follow rule: {follow!r}")
    prefix = follow.split(":", 1)[1] if follow.startswith("release:") else None
    proc = run([
        "git", "-C", str(cache), "for-each-ref",
        f"--merged={branch_ref}", f"--contains={base}",
        "--format=%(refname:strip=2)%09%(objectname)%09%(*objectname)",
        "refs/tags",
    ])
    best: tuple[tuple[int, int, int], str, str] | None = None
    for line in proc.stdout.splitlines():
        parts = line.split("\t")
        if len(parts) < 3:
            continue
        tag, object_name, peeled = parts[0], parts[1], parts[2]
        version = release_version(tag, prefix)
        if version is None:
            continue
        commit = peeled or object_name
        candidate = (version, tag, commit)
        if best is None or candidate > best:
            best = candidate
    if best is not None:
        return best[2], "release", f"refs/tags/{best[1]}"
    return base, "base", base


def snapshot_paths(snapshot_dir: Path) -> list[Path]:
    """Return the snapshot's source files, excluding ignored local build output.

    When the snapshot sits inside a Git checkout, use the index plus untracked
    non-ignored files so a local `node_modules` or build output is never folded
    into the fork delta. Outside Git, walk the tree and skip obvious build dirs.
    """
    repo = snapshot_dir.parent
    while repo != repo.parent and not (repo / ".git").exists():
        repo = repo.parent
    if (repo / ".git").exists():
        rel = snapshot_dir.relative_to(repo).as_posix()
        listed: list[str] = []
        for args in (
            ["git", "-C", str(repo), "ls-files", "-z", "--cached", "--", rel],
            ["git", "-C", str(repo), "ls-files", "-z", "--others", "--exclude-standard", "--", rel],
        ):
            proc = run(args, text=False)
            listed.extend(part.decode("utf-8", "surrogateescape") for part in proc.stdout.split(b"\0") if part)
        return [repo / path for path in sorted(set(listed)) if (repo / path).exists()]
    files: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(snapshot_dir):
        dirnames[:] = [name for name in dirnames if name not in (".git", "node_modules")]
        for filename in filenames:
            files.append(Path(dirpath) / filename)
    return sorted(files)


def copy_snapshot(snapshot_dir: Path, destination: Path) -> None:
    for child in destination.iterdir():
        if child.name == ".git":
            continue
        if child.is_dir() and not child.is_symlink():
            shutil.rmtree(child)
        else:
            child.unlink()
    for source in snapshot_paths(snapshot_dir):
        relative = source.relative_to(snapshot_dir)
        target = destination / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        if source.is_symlink():
            if target.exists() or target.is_symlink():
                target.unlink()
            symlink = os.readlink(source)
            os.symlink(symlink, target)
        else:
            shutil.copy2(source, target)


def add_worktree(cache: Path, patch_root: Path, label: str, commit: str) -> Path:
    worktree = patch_root / label
    if worktree.exists():
        shutil.rmtree(worktree)
    run(["git", "-C", str(cache), "worktree", "add", "--detach", "--force", str(worktree), commit])
    return worktree


def remove_worktree(cache: Path, worktree: Path) -> None:
    run(["git", "-C", str(cache), "worktree", "remove", "--force", str(worktree)], check=False)
    if worktree.exists():
        shutil.rmtree(worktree, ignore_errors=True)
    run(["git", "-C", str(cache), "worktree", "prune"], check=False)


def snapshot_patch(cache: Path, base: str, snapshot_dir: Path, patch_root: Path, name: str) -> Path:
    worktree = add_worktree(cache, patch_root, f"base-{name}", base)
    patch_file = patch_root / f"{name}.patch"
    try:
        copy_snapshot(snapshot_dir, worktree)
        run(["git", "-C", str(worktree), "add", "-A", "-f", "."])
        proc = subprocess.run(
            ["git", "-C", str(worktree), "diff", "--cached", "--binary", base],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        if proc.returncode != 0:
            raise DriftError(proc.stderr.decode("utf-8", "replace").strip())
        patch_file.write_bytes(proc.stdout)
    finally:
        remove_worktree(cache, worktree)
    return patch_file


def apply_patch_check(cache: Path, target: str, patch_file: Path, patch_root: Path, name: str) -> tuple[bool, list[str], str]:
    worktree = add_worktree(cache, patch_root, f"target-{name}", target)
    try:
        check = run(["git", "-C", str(worktree), "apply", "--check", str(patch_file)], check=False)
        if check.returncode == 0:
            return True, [], ""
        threeway = run(["git", "-C", str(worktree), "apply", "--3way", "--index", str(patch_file)], check=False)
        conflicts = run(
            ["git", "-C", str(worktree), "diff", "--name-only", "--diff-filter=U"], check=False
        ).stdout.splitlines()
        detail = (threeway.stderr or check.stderr or "").strip()
        return False, conflicts, detail
    finally:
        remove_worktree(cache, worktree)


def export_commit(worktree: Path, destination: Path) -> int:
    if destination.exists():
        shutil.rmtree(destination)
    destination.mkdir(parents=True)
    proc = subprocess.Popen(
        ["git", "-C", str(worktree), "archive", "--format=tar", "HEAD"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    assert proc.stdout is not None
    try:
        with tarfile.open(fileobj=proc.stdout, mode="r|") as archive:
            archive.extractall(destination)
    finally:
        proc.stdout.close()
    stderr = proc.stderr.read().decode("utf-8", "replace") if proc.stderr else ""
    if proc.wait() != 0:
        raise DriftError(stderr.strip())
    return sum(1 for path in destination.rglob("*") if path.is_file())


def apply_clean_update(
    root: Path, cache: Path, name: str, target: str, patch_file: Path, patch_root: Path
) -> tuple[str, int]:
    worktree = add_worktree(cache, patch_root, f"apply-{name}", target)
    try:
        run(["git", "-C", str(worktree), "apply", "--index", str(patch_file)])
        run(["git", "-C", str(worktree), "add", "-A", "-f", "."])
        run([
            "git", "-C", str(worktree), "-c", "user.name=matt-pi fork drift",
            "-c", "user.email=fork-drift@users.noreply.github.com",
            "commit", "-q", "-m", f"rebase fork {name} onto upstream {target[:12]}",
        ])
        commit = run(["git", "-C", str(worktree), "rev-parse", "HEAD"]).stdout.strip()
        files = export_commit(worktree, root / "forks" / name)
        return commit, files
    finally:
        remove_worktree(cache, worktree)


def analyze_fork(
    root: Path, scratch: Path, manifest_entry: dict, rule: dict[str, str], *, apply: bool
) -> dict:
    name = manifest_entry["name"]
    base = manifest_entry["upstream_base"]
    cache = scratch / "repos" / f"{name}.git"
    patch_root = scratch / "patches" / name
    patch_root.mkdir(parents=True, exist_ok=True)
    result: dict = {
        "name": name,
        "pack": rule["pack"],
        "source": rule["url"],
        "branch": rule["branch"],
        "follow": rule["follow"] or "release",
        "base": base,
        "status": "current",
    }
    try:
        branch = rule["branch"] or detect_default_branch(rule["url"])
        result["branch"] = branch
        ensure_cache(cache, rule["url"], branch, base)
        head = run(["git", "-C", str(cache), "rev-parse", f"refs/remotes/origin/{branch}"]).stdout.strip()
        target, kind, target_label = resolve_target(cache, branch, rule["follow"], base)
        result.update({
            "head": head,
            "target": target,
            "target_kind": kind,
            "target_label": target_label,
        })
        if target == base:
            return result
        patch_file = snapshot_patch(cache, base, root / "forks" / name, patch_root, name)
        clean, conflicts, detail = apply_patch_check(cache, target, patch_file, patch_root, name)
        if not clean:
            result.update({
                "status": "conflict",
                "conflict_files": conflicts,
                "detail": detail.splitlines()[-8:] if detail else [],
            })
            return result
        if not apply:
            result["status"] = "drift-clean"
            return result
        commit, files = apply_clean_update(root, cache, name, target, patch_file, patch_root)
        result.update({
            "status": "updated",
            "tree_commit": commit,
            "files": files,
            "upstream_base": target,
        })
        manifest_entry["tree_commit"] = commit
        manifest_entry["upstream_base"] = target
        manifest_entry["files"] = files
        pin = root / "yolo-packs" / "fork-pins" / name
        old_lines = pin.read_text().splitlines() if pin.exists() else []
        remote = old_lines[1] if len(old_lines) > 1 and old_lines[1] else "git@github.com:mschulkind-oss/matt-pi"
        pin.write_text(f"{commit}\n{remote}\n{target}\n")
        return result
    except DriftError as error:
        result.update({"status": "error", "error": str(error)})
        return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["check", "update"])
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    parser.add_argument("--scratch-dir", type=Path)
    parser.add_argument("--fork", action="append", dest="forks")
    parser.add_argument("--apply", action="store_true", help="Apply clean updates (update command)")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)

    root = args.root.resolve()
    if args.apply and args.command != "update":
        parser.error("--apply is only valid with update")
    if args.scratch_dir:
        scratch = args.scratch_dir
    elif os.environ.get("YOLO_DURABLE_DIR"):
        scratch = Path(os.environ["YOLO_DURABLE_DIR"]) / "work" / "fork-drift"
    else:
        scratch = Path(tempfile.gettempdir()) / "matt-pi-fork-drift"
    scratch.mkdir(parents=True, exist_ok=True)

    manifest = load_manifest(root)
    rules = load_pack_rules(root)
    entries = {entry["name"]: entry for entry in manifest["forks"]}
    selected = args.forks or [entry["name"] for entry in manifest["forks"]]
    results: list[dict] = []
    for name in selected:
        if name not in entries:
            results.append({"name": name, "status": "error", "error": "fork is not in the manifest"})
            continue
        if name not in rules:
            results.append({"name": name, "status": "error", "error": "no pack declares this fork"})
            continue
        results.append(analyze_fork(root, scratch, entries[name], rules[name], apply=args.apply and args.command == "update"))

    if args.command == "update" and args.apply and any(item["status"] == "updated" for item in results):
        save_manifest(root, manifest)

    report = {"command": args.command, "applied": bool(args.apply and args.command == "update"), "forks": results}
    if args.json:
        print(json.dumps(report, indent=2))
    else:
        for item in results:
            extra = f" ({item.get('target_label')})" if item.get("target_label") else ""
            print(f"{item['name']}: {item['status']} base={item.get('base', '?')[:12]} target={str(item.get('target', '?'))[:12]}{extra}")
            for conflict in item.get("conflict_files", []):
                print(f"  conflict: {conflict}")
            for line in item.get("detail", []):
                print(f"  {line}")
            if item.get("error"):
                print(f"  error: {item['error']}")
    errors = [item for item in results if item["status"] == "error"]
    conflicts = [item for item in results if item["status"] == "conflict"]
    if errors or conflicts:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
