"""Check tracked documentation and frozen exports without opening Pen/runtime data.

Git's index defines the publishable file set, so local-only files cannot satisfy
links. Runtime paths and symlinks are rejected before content checks. The asset
gate checks bytes, sizes and PNG header dimensions, not image/PDF visual fidelity.
Only inline Markdown links are checked; external URLs are never requested.
"""

import argparse
import hashlib
import json
import re
import struct
import subprocess
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from urllib.parse import unquote, urlsplit

EXPORT_DIR = PurePosixPath("design/exports/v0.1")
REQUIRED = ("README.md", "AGENTS.md", "LICENSE", "NOTICE")
PRIVATE_PARTS = {".local", ".agent-workbench", ".venv", "node_modules", "__pycache__"}
PRIVATE_SUFFIXES = {".db", ".sqlite", ".sqlite3", ".log", ".pem", ".key", ".pyc"}
LINK = re.compile(r"!?\[[^\]\n]*\]\((<[^>\n]+>|[^\s)]+)(?:\s+[\"'][^)\n]*[\"'])?\)")


@dataclass(frozen=True)
class Issue:
    """A safe diagnostic: location and category, never the source file's contents."""

    category: str
    path: str
    detail: str


def private_path(name: str) -> bool:
    """Reject runtime/credential filenames by metadata; ENV bodies are never read."""
    path = PurePosixPath(name)
    return (
        bool(set(path.parts) & PRIVATE_PARTS)
        or path.suffix.lower() in PRIVATE_SUFFIXES
        or (path.name.startswith(".env") and path.name != ".env.example")
        or path.name in {"auth.json", "credentials.json"}
        or path.name.endswith((".db-wal", ".db-shm", ".sqlite-wal", ".sqlite-shm"))
    )


def regular_file(root: Path, name: str) -> Path:
    """Resolve a canonical repository-relative regular file and reject symlinks.

    This bounds the checker to the selected checkout. It is a repository-quality
    guard, not an OS sandbox against a process concurrently replacing directories.
    """
    relative = PurePosixPath(name)
    if relative.is_absolute() or ".." in relative.parts or str(relative) != name:
        raise ValueError("non-canonical repository path")
    if "\\" in name:
        raise ValueError("backslash in repository path")
    path = root
    for part in relative.parts:
        path /= part
        if path.is_symlink():
            raise ValueError("symlinks are not checked")
    path.resolve(strict=True).relative_to(root)
    if not path.is_file():
        raise ValueError("not a regular file")
    return path


def markdown_targets(text: str):
    """Yield inline destinations outside fenced/inline code, without network I/O.

    CommonMark reference definitions, HTML links and heading-anchor validation are
    intentionally outside this initial gate; the contributor guide states this.
    """
    fence = None
    for line in text.splitlines():
        marker = re.match(r"^\s{0,3}(`{3,}|~{3,})", line)
        if marker:
            token = marker.group(1)
            if fence is None:
                fence = token
            elif token[0] == fence[0] and len(token) >= len(fence):
                fence = None
            continue
        if fence is not None or line.startswith("    "):
            continue
        prose = re.sub(r"(`+).*?\1", "", line)
        for match in LINK.finditer(prose):
            yield match.group(1).removeprefix("<").removesuffix(">")


def check_links(root: Path, files: dict[str, Path]) -> list[Issue]:
    """Require local destinations to be inside the published index, including dirs."""
    issues = []
    for name, path in files.items():
        if path.suffix.lower() != ".md":
            continue
        try:
            text = path.read_text(encoding="utf-8")
            for target in markdown_targets(text):
                parsed = urlsplit(target)
                if parsed.scheme or parsed.netloc or not parsed.path:
                    continue
                destination = unquote(parsed.path)
                if Path(destination).is_absolute():
                    raise ValueError("absolute local link")
                resolved = (path.parent / destination).resolve()
                relative = resolved.relative_to(root).as_posix()
                directory_prefix = relative.rstrip("/") + "/"
                if relative not in files and not any(
                    file.startswith(directory_prefix) for file in files
                ):
                    issues.append(Issue("link", name, "target missing from tracked files"))
        except (OSError, UnicodeError, ValueError):
            issues.append(Issue("link", name, "unreadable document or unsafe destination"))
    return issues


def check_assets(root: Path, files: dict[str, Path]) -> list[Issue]:
    """Cross-check the full frozen export set, manifest, checksum list and PNG sizes.

    Manifest paths must be direct PNG/PDF children of EXPORT_DIR and already pass
    the index/path gate. Thus a malicious manifest cannot request reading a Pen,
    ENV, unrelated checkout or arbitrary local file. Bad shapes fail as issues.
    """
    issues = []
    manifest_name = str(EXPORT_DIR / "VALIDATION.json")
    sums_name = str(EXPORT_DIR / "SHA256SUMS.txt")
    try:
        manifest = json.loads(files[manifest_name].read_text(encoding="utf-8"))
        assets = manifest["assets"]
        if not isinstance(assets, list) or not assets:
            raise ValueError("assets must be nonempty")
        expected = {manifest_name, sums_name}
        expected_sums = {}
        for asset in assets:
            if not isinstance(asset, dict) or not isinstance(asset.get("path"), str):
                raise ValueError("invalid asset entry")
            name = asset["path"]
            relative = PurePosixPath(name)
            if (
                relative.parent != EXPORT_DIR
                or relative.suffix not in {".png", ".pdf"}
                or name in expected
            ):
                raise ValueError("duplicate or out-of-scope asset")
            digest = asset.get("sha256")
            size = asset.get("size")
            if (
                not isinstance(digest, str)
                or re.fullmatch(r"[0-9a-f]{64}", digest) is None
                or type(size) is not int
                or size < 0
            ):
                raise ValueError("invalid asset metadata")
            path = files[name]
            expected.add(name)
            expected_sums[relative.name] = digest
            with path.open("rb") as stream:
                actual_digest = hashlib.file_digest(stream, "sha256").hexdigest()
            if actual_digest != digest or path.stat().st_size != size:
                issues.append(Issue("asset", name, "checksum or size mismatch"))
            if relative.suffix == ".png":
                with path.open("rb") as stream:
                    header = stream.read(24)
                dimensions = asset.get("dimensions")
                if (
                    len(header) != 24
                    or header[:8] != b"\x89PNG\r\n\x1a\n"
                    or header[12:16] != b"IHDR"
                    or not isinstance(dimensions, list)
                    or len(dimensions) != 2
                    or any(type(value) is not int or value <= 0 for value in dimensions)
                    or list(struct.unpack(">II", header[16:24])) != dimensions
                ):
                    issues.append(Issue("asset", name, "PNG dimensions/header mismatch"))
        actual = {name for name in files if name.startswith(str(EXPORT_DIR) + "/")}
        if actual != expected:
            issues.append(Issue("manifest", str(EXPORT_DIR), "tracked export set mismatch"))
        disk_names = {str(EXPORT_DIR / path.name) for path in (root / EXPORT_DIR).iterdir()}
        if disk_names != expected:
            issues.append(Issue("manifest", str(EXPORT_DIR), "working export set mismatch"))
        actual_sums = {}
        for line in files[sums_name].read_text(encoding="utf-8").splitlines():
            match = re.fullmatch(r"([0-9a-f]{64})  ([^/\\]+)", line)
            if match is None or match.group(2) in actual_sums:
                raise ValueError("malformed/duplicate checksum entry")
            actual_sums[match.group(2)] = match.group(1)
        if actual_sums != expected_sums:
            issues.append(Issue("manifest", sums_name, "checksum index mismatch"))
    except (OSError, UnicodeError, ValueError, KeyError, TypeError):
        issues.append(Issue("manifest", manifest_name, "missing or invalid asset manifest/index"))
    return issues


def check_repository(root: Path) -> list[Issue]:
    """Inspect only selected tracked files; every failure produces a nonzero CLI exit."""
    root = root.resolve(strict=True)
    result = subprocess.run(
        ["git", "-C", str(root), "ls-files", "--cached", "-z"],
        capture_output=True,
        check=True,
    )
    issues = []
    files = {}
    for raw_name in result.stdout.split(b"\0"):
        if not raw_name:
            continue
        name = raw_name.decode("utf-8")
        if private_path(name):
            issues.append(Issue("policy", name, "runtime or credential path is tracked"))
            continue
        try:
            files[name] = regular_file(root, name)
        except (OSError, ValueError):
            issues.append(Issue("path", name, "missing, unsafe or symlinked tracked file"))
    for required in REQUIRED:
        if required not in files:
            issues.append(Issue("required", required, "required tracked file unavailable"))
    license_file = files.get("LICENSE")
    if license_file:
        license_text = license_file.read_text(encoding="utf-8")
        if "Apache License" not in license_text or "Version 2.0" not in license_text:
            issues.append(Issue("required", "LICENSE", "expected Apache-2.0 license"))
    return issues + check_links(root, files) + check_assets(root, files)


def main() -> int:
    """Accept an explicit fixture/root path; never dump Git stderr or source bodies."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    root = parser.parse_args().root
    try:
        issues = check_repository(root)
    except (OSError, UnicodeError, ValueError, subprocess.CalledProcessError):
        print("repository-quality: invalid or unreadable Git checkout")
        return 2
    for issue in issues:
        print(f"{issue.category}: {issue.path}: {issue.detail}")
    if issues:
        print(f"repository-quality: FAIL ({len(issues)} issues)")
        return 1
    print("repository-quality: PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
