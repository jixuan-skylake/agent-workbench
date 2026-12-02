"""Exercise the repository gate using disposable Git indexes and synthetic assets.

These tests run the real CLI, not mocks of its parsers. Every fixture lives in a
temporary directory; existing Pen files, exports, accounts and runtime data are
never altered. Minimal PNG/PDF bytes test metadata integrity, not visual fidelity.
"""

import hashlib
import json
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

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

    def run_gate(self):
        return subprocess.run(
            [sys.executable, "-B", str(SCRIPT), "--root", str(self.root)],
            capture_output=True,
            text=True,
            timeout=15,
        )

    def assert_blocked(self, category):
        result = self.run_gate()
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn(category, result.stdout + result.stderr)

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
        self.assertIn("policy", result.stdout)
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
        path = self.root / EXPORTS / "VALIDATION.json"
        path.write_text(json.dumps({"assets": [{"path": "../../outside.pdf"}]}))
        self.assert_blocked("manifest")

    def test_malformed_manifest_reports_failure_without_traceback(self):
        self.write(EXPORTS / "VALIDATION.json", "{not json")
        result = self.run_gate()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("manifest", result.stdout)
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


if __name__ == "__main__":
    unittest.main()
