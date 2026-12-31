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
    from_local_ref = bool(oid)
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
        if from_local_ref:
            forked = retain_local_oid(fork_input, root, name, oid)
        else:
            forked = fork_input.ensure(root, name)
    except Exception as error:
        print(f"patch-ref: could not retain {oid}: {error}", file=sys.stderr)
        return 4
    print(f"{ref} {forked}")
    return 0


def retain_local_oid(fork_input, root: Path, name: str, oid: str) -> str:
    """Retain a locally resolved patch/<name> commit in the shared fork-input mirror."""
    import fcntl
    cache = fork_input.mirror_path(root, name)
    cache.parent.mkdir(parents=True, exist_ok=True)
    with (cache.parent / ('.' + cache.name + '.lock')).open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not (cache / 'HEAD').exists():
            cache.mkdir(parents=True, exist_ok=True)
            init = subprocess.run(['git', 'init', '-q', '--bare', str(cache)], capture_output=True, text=True)
            if init.returncode:
                raise RuntimeError(f'cannot initialize mirror {cache}: {init.stderr.strip()}')
        has_commit = subprocess.run(
            ['git', '-C', str(cache), 'cat-file', '-e', oid + '^{commit}'],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        ).returncode == 0
        if not has_commit:
            fetched = subprocess.run(
                ['git', '-C', str(cache), 'fetch', '--no-tags', str(root), oid],
                capture_output=True, text=True,
            )
            if fetched.returncode:
                raise RuntimeError(f'cannot fetch commit {oid} from {root}: {fetched.stderr.strip()}')
        retained = subprocess.run(
            ['git', '-C', str(cache), 'update-ref', f'refs/fork-inputs/{oid}', oid],
            capture_output=True, text=True,
        )
        if retained.returncode:
            raise RuntimeError(f'cannot retain commit {oid} in {cache}: {retained.stderr.strip()}')
    return oid


if __name__ == "__main__":
    sys.exit(main())
