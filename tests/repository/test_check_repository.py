"""Exercise the repository gate using disposable Git indexes and synthetic assets.

These tests run the real CLI, not mocks of its parsers. Every fixture lives in a
temporary directory; existing Pen files, exports, accounts and runtime data are
never altered. Minimal PNG/PDF bytes test metadata integrity, not visual fidelity.
"""

import hashlib
import json
import os
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "check_repository.py"
EXPORTS = Path("design/exports/v0.1")


class RepositoryGateTests(unittest.TestCase):
    """Failures must block CI while valid repository-local documents remain usable."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="workbench-ci-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.git("init", "--quiet")
        self.write("README.md", "# 合成测试仓库\n[图](design/exports/v0.1/preview.png)\n")
        self.write("AGENTS.md", "# 合作约定\n")
        self.write("NOTICE", "Synthetic test project\n")
        self.write("LICENSE", "Apache License\nVersion 2.0, January 2004\n")
        image = b"\x89PNG\r\n\x1a\n" + struct.pack(">I4sII", 13, b"IHDR", 2, 3)
        self.write(EXPORTS / "preview.png", image)
        self.write(EXPORTS / "preview.pdf", b"%PDF-1.4\nsynthetic fixture\n")
        self.refresh_manifest()
        self.git("add", ".")

    def git(self, *args):
        """Use the fixture's real index; no commit, author identity or remote is needed."""
        return subprocess.run(
            ["git", "-C", str(self.root), *args],
            capture_output=True,
            text=True,
            check=True,
            env=git_test_env(),
        )

    def write(self, name, content):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(content, bytes):
            path.write_bytes(content)
        else:
            path.write_text(content, encoding="utf-8")

    def refresh_manifest(self):
        """Describe the hand-built fixtures without using the gate's implementation."""
        assets = []
        for name in ("preview.png", "preview.pdf"):
            relative = EXPORTS / name
            data = (self.root / relative).read_bytes()
            item = {
                "path": relative.as_posix(),
                "sha256": hashlib.sha256(data).hexdigest(),
                "size": len(data),
            }
            if name.endswith(".png"):
                item["dimensions"] = [2, 3]
            assets.append(item)
        self.write(EXPORTS / "VALIDATION.json", json.dumps({"assets": assets}))
        self.write(
            EXPORTS / "SHA256SUMS.txt",
            "".join(f"{item['sha256']}  {Path(item['path']).name}\n" for item in assets),
        )

    def run_gate(self, *, stage_updates=True, extra_env=None):
        """Stage fixture edits; intentionally untracked targets stay outside the index."""
        if stage_updates:
            self.git("add", "--update")
        return subprocess.run(
            [sys.executable, "-B", str(SCRIPT), "--root", str(self.root)],
            capture_output=True,
            text=True,
            timeout=15,
            env={**os.environ, **(extra_env or {})},
        )

    def assert_blocked(self, category):
        result = self.run_gate()
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertTrue(
            any(line.startswith(category + ": ") for line in result.stdout.splitlines()),
            result.stdout + result.stderr,
        )

    def test_valid_repository_passes(self):
        result = self.run_gate()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_missing_relative_link_is_blocked(self):
        self.write("README.md", "[缺失](missing.md)\n")
        self.assert_blocked("link")

    def test_untracked_link_target_is_blocked(self):
        self.write("README.md", "[未提交](draft.md)\n")
        self.write("draft.md", "Only local\n")
        self.assert_blocked("link")

    def test_encoded_chinese_link_and_tracked_directory_pass(self):
        self.write("docs/说明 文件.md", "# 合成内容\n")
        self.write(
            "README.md",
            "[说明](docs/%E8%AF%B4%E6%98%8E%20%E6%96%87%E4%BB%B6.md) [目录](docs/)\n",
        )
        self.git("add", ".")
        result = self.run_gate()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_external_links_anchors_and_code_examples_are_skipped(self):
        self.write(
            "README.md",
            "[外部](https://example.invalid/no-network) [锚点](#目标)\n"
            "`[代码](not-a-file.md)`\n```md\n[示例](also-not-a-file.md)\n```\n",
        )
        result = self.run_gate()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_link_outside_repository_is_blocked(self):
        self.write("README.md", "[越界](../outside.md)\n")
        self.assert_blocked("link")

    def test_absolute_local_link_is_blocked(self):
        self.write("README.md", "[本机](/some-personal-folder/readme.md)\n")
        self.assert_blocked("link")

    def test_symlinked_markdown_is_blocked(self):
        (self.root / "alias.md").symlink_to(self.root / "README.md")
        self.git("add", "alias.md")
        self.assert_blocked("path")

    def test_tracked_runtime_files_are_blocked_without_printing_contents(self):
        self.write(".env", "SYNTHETIC_TEST_SENTINEL\n")
        self.git("add", "-f", ".env")
        result = self.run_gate()
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(any(line.startswith("policy: ") for line in result.stdout.splitlines()))
        self.assertNotIn("SYNTHETIC_TEST_SENTINEL", result.stdout + result.stderr)

    def test_env_example_is_allowed(self):
        self.write(".env.example", "# Empty example\n")
        self.git("add", ".env.example")
        result = self.run_gate()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_asset_byte_change_is_blocked(self):
        with (self.root / EXPORTS / "preview.png").open("ab") as stream:
            stream.write(b"changed")
        self.assert_blocked("asset")

    def test_png_dimensions_must_match_manifest(self):
        path = self.root / EXPORTS / "VALIDATION.json"
        manifest = json.loads(path.read_text())
        manifest["assets"][0]["dimensions"] = [20, 30]
        path.write_text(json.dumps(manifest))
        self.assert_blocked("asset")

    def test_extra_tracked_export_is_blocked(self):
        self.write(EXPORTS / "unexpected.txt", "Not in the manifest\n")
        self.git("add", ".")
        self.assert_blocked("manifest")

    def test_duplicate_manifest_asset_is_blocked(self):
        path = self.root / EXPORTS / "VALIDATION.json"
        manifest = json.loads(path.read_text())
        manifest["assets"].append(manifest["assets"][0])
        path.write_text(json.dumps(manifest))
        self.assert_blocked("manifest")

    def test_manifest_cannot_read_outside_export_directory(self):
        data = b"%PDF-1.4\ncomplete out-of-scope synthetic fixture\n"
        self.write("design/other.pdf", data)
        self.git("add", "design/other.pdf")
        asset = {
            "path": "design/other.pdf",
            "sha256": hashlib.sha256(data).hexdigest(),
            "size": len(data),
        }
        self.write(EXPORTS / "VALIDATION.json", json.dumps({"assets": [asset]}))
        self.write(EXPORTS / "SHA256SUMS.txt", asset["sha256"] + "  other.pdf\n")
        self.assert_blocked("asset-scope")

    def test_malformed_manifest_reports_failure_without_traceback(self):
        self.write(EXPORTS / "VALIDATION.json", "{not json")
        result = self.run_gate()
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(any(line.startswith("manifest: ") for line in result.stdout.splitlines()))
        self.assertNotIn("Traceback", result.stderr)

    def test_invalid_manifest_shape_is_blocked(self):
        self.write(EXPORTS / "VALIDATION.json", json.dumps({"assets": [None]}))
        self.assert_blocked("manifest")

    def test_hash_list_cannot_silently_disagree(self):
        self.write(EXPORTS / "SHA256SUMS.txt", "0" * 64 + "  preview.png\n")
        self.assert_blocked("manifest")

    def test_missing_license_is_blocked(self):
        (self.root / "LICENSE").unlink()
        self.assert_blocked("required")

    def test_root_directory_link_passes(self):
        self.write("README.md", "[根目录](.) [同目录](./)\n")
        result = self.run_gate()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_untracked_file_symlink_cannot_satisfy_link(self):
        (self.root / "alias.md").symlink_to(self.root / "AGENTS.md")
        self.write("README.md", "[未提交别名](alias.md)\n")
        self.assert_blocked("link")

    def test_untracked_directory_symlink_cannot_satisfy_link(self):
        self.write("docs/target.md", "# Synthetic tracked target\n")
        self.git("add", "docs")
        (self.root / "shortcut").symlink_to(self.root / "docs", target_is_directory=True)
        self.write("README.md", "[未提交目录](shortcut/target.md)\n")
        self.assert_blocked("link")

    def test_sqlite_sidecars_and_env_directory_are_blocked(self):
        names = (
            "state.sqlite3-wal",
            "state.sqlite3-shm",
            "state.db-journal",
            "state.sqlite-journal",
            ".env/config.json",
            ".ENV",
            "STATE.ENV",
            ".Local/state.json",
            "id_ed25519",
            "id_rsa",
            "certificate.p12",
            "certificate.pfx",
        )
        for name in names:
            with self.subTest(name=name):
                self.write(name, "Synthetic empty-of-secrets fixture\n")
                self.git("add", "-f", name)
                try:
                    self.assert_blocked("policy")
                finally:
                    self.git("rm", "-f", name)

    def test_public_ssh_key_filename_is_allowed(self):
        self.write("id_ed25519.pub", "synthetic-public-key-example\n")
        self.git("add", "id_ed25519.pub")
        result = self.run_gate()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_index_symlink_mode_is_blocked_even_with_regular_working_file(self):
        self.write("alias.md", "README.md")
        object_id = self.git("hash-object", "-w", "alias.md").stdout.strip()
        self.git("update-index", "--add", "--cacheinfo", f"120000,{object_id},alias.md")
        result = self.run_gate(stage_updates=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(any(line.startswith("path: ") for line in result.stdout.splitlines()))

    def test_staged_bad_document_cannot_be_masked_by_unstaged_fix(self):
        self.write("README.md", "[坏链接](missing.md)\n")
        self.git("add", "README.md")
        self.write("README.md", "# Unstaged repaired document\n")
        result = self.run_gate(stage_updates=False)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertTrue(any(line.startswith("link: ") for line in result.stdout.splitlines()))

    def test_unstaged_bad_document_does_not_change_staged_view(self):
        self.write("README.md", "[尚未提交的坏链接](missing.md)\n")
        result = self.run_gate(stage_updates=False)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_ignored_finder_metadata_does_not_break_export_set(self):
        self.write(".gitignore", ".DS_Store\n")
        self.git("add", ".gitignore")
        self.write(EXPORTS / ".DS_Store", b"synthetic finder metadata")
        result = self.run_gate()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_nested_list_links_are_checked(self):
        self.write("README.md", "1. 项目\n    - [嵌套缺失](missing.md)\n")
        self.assert_blocked("link")

    def test_badge_outer_links_are_checked(self):
        self.write("README.md", "[![图](design/exports/v0.1/preview.png)](missing.md)\n")
        self.assert_blocked("link")

    def test_untracked_unignored_export_is_blocked(self):
        self.write(EXPORTS / "not-staged.txt", "Synthetic unexpected export\n")
        self.assert_blocked("manifest")

    def test_parenthesized_filename_and_reference_links_are_supported(self):
        self.write("docs/a(b).md", "# Synthetic document\n")
        self.git("add", "docs")
        self.write("README.md", "[合法](docs/a(b).md) [引用][ref]\n\n[ref]: docs/a(b).md\n")
        result = self.run_gate()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_reference_missing_target_is_blocked(self):
        self.write("README.md", "[引用][missing]\n\n[missing]: unavailable.md\n")
        self.assert_blocked("link")

    def test_git_environment_cannot_redirect_checker_or_fixture_index(self):
        """An expendable sentinel index detects redirection without real user data."""
        with tempfile.TemporaryDirectory(prefix="workbench-git-sentinel-") as folder:
            sentinel = Path(folder)
            subprocess.run(
                ["git", "init", "--quiet", str(sentinel)], check=True, env=git_test_env()
            )
            (sentinel / "sentinel.txt").write_text("synthetic sentinel\n")
            subprocess.run(["git", "-C", str(sentinel), "add", "."], check=True, env=git_test_env())
            index = sentinel / ".git/index"
            before = index.read_bytes()
            poisoned = {
                "GIT_DIR": str(sentinel / ".git"),
                "GIT_WORK_TREE": str(sentinel),
                "GIT_INDEX_FILE": str(index),
                "GIT_COMMON_DIR": str(sentinel / ".git"),
            }
            result = self.run_gate(extra_env=poisoned)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            with patch.dict(os.environ, poisoned):
                nested = subprocess.run(
                    [
                        sys.executable,
                        "-B",
                        "-m",
                        "unittest",
                        "discover",
                        "-s",
                        "tests/repository",
                        "-k",
                        "test_valid_repository_passes",
                    ],
                    cwd=SCRIPT.parent.parent,
                    capture_output=True,
                    text=True,
                    timeout=20,
                )
            self.assertEqual(nested.returncode, 0, nested.stdout + nested.stderr)
            self.assertEqual(index.read_bytes(), before)


def git_test_env():
    """Bound synthetic Git commands to their fixture, independent of caller hooks."""
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
    return env


if __name__ == "__main__":
    unittest.main()
