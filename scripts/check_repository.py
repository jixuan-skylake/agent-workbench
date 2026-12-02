"""Validate the publishable Git index, never Pen/credential bodies or external URLs.

Tracked content comes from index blobs, so an unstaged repair cannot hide a bad
staged document. Modes and private paths are checked before reading any blobs.
CommonMark parsing uses markdown-it-py. Asset hashes and PNG dimensions establish
integrity, not rendering correctness or a complete secret audit.
"""

import argparse
import hashlib
import json
import os
import posixpath
import re
import struct
import subprocess
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from urllib.parse import unquote, urlsplit

from markdown_it import MarkdownIt

EXPORT_DIR = PurePosixPath("design/exports/v0.1")
REQUIRED = ("README.md", "AGENTS.md", "LICENSE", "NOTICE")
PRIVATE_PARTS = {".local", ".agent-workbench", ".venv", "node_modules", "__pycache__"}
PRIVATE_SUFFIXES = {".db", ".sqlite", ".sqlite3", ".log", ".pem", ".key", ".pyc", ".p12", ".pfx"}
PRIVATE_NAMES = {"auth.json", "credentials.json", "id_rsa", "id_ecdsa", "id_ed25519", "id_dsa"}


@dataclass(frozen=True)
class Issue:
    """A diagnostic contains a category/location, never inspected source text."""

    category: str
    path: str
    detail: str


def git(root: Path, *arguments: str) -> bytes:
    """Read the selected checkout without inheriting caller index/config redirects.

    User/system config is unnecessary for these local, network-free operations.
    No credential/config values are printed or passed to another service.
    """
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
    return subprocess.run(
        ["git", "-C", str(root), *arguments], capture_output=True, check=True, env=env
    ).stdout


def private_path(name: str) -> bool:
    """Recognize runtime/private filenames case-insensitively, without opening them."""
    path = PurePosixPath(name.casefold())
    env_path = any(part.startswith(".env") for part in path.parts[:-1]) or (
        path.name != ".env.example" and (path.name.startswith(".env") or path.suffix == ".env")
    )
    return (
        bool(set(path.parts) & PRIVATE_PARTS)
        or path.suffix in PRIVATE_SUFFIXES
        or path.name in PRIVATE_NAMES
        or re.search(r"\.(?:db|sqlite3?)-(?:wal|shm|journal)$", path.name) is not None
        or env_path
    )


@dataclass
class GitIndex:
    """Only regular stage-zero entries are eligible for content checks.

    Reading object IDs avoids filesystem symlinks and working-copy ambiguity.
    Pen bodies are forbidden even if a future caller accidentally requests one;
    links to tracked Pen files need only their metadata.
    """

    root: Path
    files: dict[str, str]

    def read(self, name: str) -> bytes:
        if PurePosixPath(name).suffix.lower() == ".pen" or private_path(name):
            raise ValueError("content reading forbidden")
        return git(self.root, "cat-file", "blob", self.files[name])


def load_index(root: Path) -> tuple[GitIndex, list[Issue]]:
    """Reject conflicts, symlinks and submodules using Git modes on every OS."""
    issues = []
    files = {}
    for entry in git(root, "ls-files", "--stage", "-z").split(b"\0"):
        if not entry:
            continue
        metadata, raw_name = entry.split(b"\t", 1)
        mode, object_id, stage = metadata.decode("ascii").split()
        name = raw_name.decode("utf-8")
        relative = PurePosixPath(name)
        if private_path(name):
            issues.append(Issue("policy", name, "runtime or credential path is tracked"))
        elif (
            mode not in {"100644", "100755"}
            or stage != "0"
            or relative.is_absolute()
            or ".." in relative.parts
            or str(relative) != name
            or "\\" in name
        ):
            issues.append(Issue("path", name, "unsafe mode, conflict or non-canonical path"))
        else:
            files[name] = object_id
    return GitIndex(root, files), issues


def markdown_targets(text: str):
    """Yield CommonMark links/images, including nested badges and references.

    Code blocks/inline code produce no link tokens. HTML and the existence of
    heading anchors are outside this gate; no external URL is requested.
    """
    pending = list(MarkdownIt("commonmark").parse(text))
    while pending:
        token = pending.pop()
        if token.type in {"link_open", "image"}:
            target = token.attrGet("href" if token.type == "link_open" else "src")
            if target is not None:
                yield target
        pending.extend(token.children or [])


def check_links(index: GitIndex) -> list[Issue]:
    """Resolve URL dot segments against indexed paths, never local symlink aliases."""
    issues = []
    for name in index.files:
        if PurePosixPath(name).suffix.lower() != ".md":
            continue
        try:
            for target in markdown_targets(index.read(name).decode("utf-8")):
                parsed = urlsplit(target)
                if parsed.scheme or parsed.netloc or not parsed.path:
                    continue
                destination = unquote(parsed.path)
                if destination.startswith("/") or "\\" in destination:
                    raise ValueError("absolute or non-URL local path")
                relative = posixpath.normpath(str(PurePosixPath(name).parent / destination))
                if relative == ".." or relative.startswith("../"):
                    raise ValueError("link outside repository")
                is_root = relative == "."
                is_directory = any(file.startswith(relative + "/") for file in index.files)
                if not (is_root or is_directory or relative in index.files):
                    issues.append(Issue("link", name, "target missing from tracked files"))
        except (UnicodeError, ValueError):
            issues.append(Issue("link", name, "invalid document or unsafe destination"))
    return issues


def check_assets(index: GitIndex) -> list[Issue]:
    """Check all indexed exports; extra non-ignored local exports also fail.

    Asset-scope rejection precedes any blob read, with a distinct diagnostic.
    Invalid types/duplicates/indices fail without source dumps. Ignored Finder
    metadata is not part of the publishable file collection.
    """
    issues = []
    manifest_name = str(EXPORT_DIR / "VALIDATION.json")
    sums_name = str(EXPORT_DIR / "SHA256SUMS.txt")
    try:
        assets = json.loads(index.read(manifest_name))["assets"]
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
                or str(relative) != name
            ):
                issues.append(Issue("asset-scope", manifest_name, "out-of-scope asset path"))
                continue
            if name in expected:
                raise ValueError("duplicate asset")
            digest, size = asset.get("sha256"), asset.get("size")
            if (
                not isinstance(digest, str)
                or re.fullmatch(r"[0-9a-f]{64}", digest) is None
                or type(size) is not int
                or size < 0
            ):
                raise ValueError("invalid asset metadata")
            data = index.read(name)
            expected.add(name)
            expected_sums[relative.name] = digest
            if hashlib.sha256(data).hexdigest() != digest or len(data) != size:
                issues.append(Issue("asset", name, "checksum or size mismatch"))
            if relative.suffix == ".png":
                header, dimensions = data[:24], asset.get("dimensions")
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
        actual = {name for name in index.files if name.startswith(str(EXPORT_DIR) + "/")}
        if actual != expected:
            issues.append(Issue("manifest", str(EXPORT_DIR), "tracked export set mismatch"))
        if git(
            index.root, "ls-files", "--others", "--exclude-standard", "-z", "--", str(EXPORT_DIR)
        ):
            issues.append(Issue("manifest", str(EXPORT_DIR), "untracked export files"))
        actual_sums = {}
        for line in index.read(sums_name).decode("utf-8").splitlines():
            match = re.fullmatch(r"([0-9a-f]{64})  ([^/\\]+)", line)
            if match is None or match.group(2) in actual_sums:
                raise ValueError("malformed/duplicate checksum entry")
            actual_sums[match.group(2)] = match.group(1)
        if actual_sums != expected_sums:
            issues.append(Issue("manifest", sums_name, "checksum index mismatch"))
    except (UnicodeError, ValueError, KeyError, TypeError):
        issues.append(Issue("manifest", manifest_name, "missing or invalid asset manifest/index"))
    return issues


def check_repository(root: Path) -> list[Issue]:
    """Check the selected index; invalid/private entries never reach content reads."""
    index, issues = load_index(root.resolve(strict=True))
    for required in REQUIRED:
        if required not in index.files:
            issues.append(Issue("required", required, "required tracked file unavailable"))
    if "LICENSE" in index.files:
        text = index.read("LICENSE").decode("utf-8")
        if "Apache License" not in text or "Version 2.0" not in text:
            issues.append(Issue("required", "LICENSE", "expected Apache-2.0 license"))
    return issues + check_links(index) + check_assets(index)


def main() -> int:
    """Return 1 for findings, 2 for Git/I/O errors; omit source bodies from diagnostics."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    root = parser.parse_args().root
    try:
        issues = check_repository(root)
    except (OSError, UnicodeError, ValueError, subprocess.CalledProcessError):
        print("repository-quality: invalid or unreadable Git checkout")
        return 2
    for issue in issues:
        location = json.dumps(issue.path, ensure_ascii=False)
        print(f"{issue.category}: {location}: {issue.detail}")
    if issues:
        print(f"repository-quality: FAIL ({len(issues)} issues)")
        return 1
    print("repository-quality: PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
