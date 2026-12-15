#!/usr/bin/env python3
"""Resolve a patch/<name> ref and retain its commit in the shared fork-input mirror."""
import importlib.util
import os
from pathlib import Path
import subprocess
import sys

HERE = Path(__file__).resolve().parent


def load_fork_input():
    spec = importlib.util.spec_from_file_location("fork_input", HERE / "fork_input.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def resolve_root() -> Path:
    for key in ("FORK_INPUT_ROOT", "PI_FORKS_ROOT"):
        value = os.environ.get(key)
        if value:
            return Path(value)
    result = subprocess.run(
        ["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True
    )
    if result.returncode == 0 and result.stdout.strip():
        return Path(result.stdout.strip())
    return Path.cwd()


def main() -> int:
    if len(sys.argv) != 2 or not sys.argv[1].startswith("patch/"):
        print("usage: patch-ref.py patch/<name>", file=sys.stderr)
        return 2
    ref = sys.argv[1]
    name = ref[len("patch/"):]
    if not name or "/" in name:
        print(f"patch-ref: invalid ref {ref!r}", file=sys.stderr)
        return 2
    root = resolve_root()
    resolved = subprocess.run(
        ["git", "-C", str(root), "rev-parse", "--verify", f"refs/heads/{ref}^{{commit}}"],
        capture_output=True, text=True,
    )
    oid = resolved.stdout.strip() if resolved.returncode == 0 else ""
    if not oid:
        pin = root / "yolo-packs" / "fork-pins" / name
        try:
            lines = pin.read_text().splitlines()
        except OSError:
            lines = []
        if len(lines) == 3 and len(lines[0]) == 40:
            oid = lines[0]
    if not oid:
        print(f"patch-ref: cannot resolve {ref} in {root}", file=sys.stderr)
        return 4
    try:
        fork_input = load_fork_input()
        forked = fork_input.ensure(root, name)
    except Exception as error:
        print(f"patch-ref: could not retain {oid}: {error}", file=sys.stderr)
        return 4
    print(f"{ref} {forked}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
