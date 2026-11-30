"""Synthetic remote refs for the weekly source scanner; no target code or network."""
import contextlib
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
scanner = runpy.run_path(str(ROOT / "scripts/ci/scan-branch-sources.py"))["scan"]


class BranchSources(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.repo = Path(work.name)
        cwd = os.getcwd()
        self.addCleanup(os.chdir, cwd)
        os.chdir(self.repo)
        self.enterContext(patch.dict(os.environ, {
            "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull,
            "GITHUB_STEP_SUMMARY": str(self.repo / "summary"), "RUNNER_TEMP": str(self.repo),
        }))
        self.git("init", "-q", "--template=", "-b", "main")
        Path("module.ts").write_text('throw Error("this code must not execute")\n')
        Path("module-link.ts").symlink_to("module.ts")
        Path(".semgrepignore").write_text("*\n")
        self.git("add", ".")
        self.git("commit", "-qm", "fixture")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("update-ref", "refs/remotes/origin/alias", "HEAD")
        Path("module.ts").write_text("export const onlyOnOldBranch = true\n")
        self.git("commit", "-qam", "old branch")
        self.git("update-ref", "refs/remotes/origin/old", "HEAD")

    def git(self, *args):
        subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
                        "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                        *args], check=True, capture_output=True)

    @contextlib.contextmanager
    def fake_scanner(self, outcome):
        run = subprocess.run

        def run_or_scan(cmd, *args, **kwargs):
            if cmd[0] != "semgrep":
                return run(cmd, *args, **kwargs)
            source = kwargs["cwd"]
            included = sorted(p.relative_to(source).as_posix() for p in source.rglob("*.ts"))
            self.assertEqual(len(included), 2)
            self.assertTrue(all(p.endswith("/module.ts") for p in included))
            self.assertNotEqual((source / ".semgrepignore").read_text().strip(), "*")
            if outcome != "no report":
                report = {"paths": {"scanned": included if outcome != "missing file" else []},
                          "results": [], "errors": [{"type": "Timeout", "path": included[0]}] if outcome == "timeout" else []}
                Path(cmd[cmd.index("--output") + 1]).write_text(json.dumps(report))
            return subprocess.CompletedProcess(cmd, 2 if outcome == "process error" else 0)

        with patch.object(subprocess, "run", side_effect=run_or_scan):
            yield

    def test_alias_and_old_tip_are_covered_without_checkout(self):
        with self.fake_scanner("ok"):
            scanner()
        summary = Path(os.environ["GITHUB_STEP_SUMMARY"]).read_text()
        self.assertIn("3 branches, 2 distinct tips, 2 unique path/blob pairs", summary)
        self.assertIn("complete: 3 branches", summary)
        self.assertNotIn("refs/remotes/origin/", summary)
        self.assertNotIn("module.ts", summary)

    def test_failure_and_incomplete_coverage_raise(self):
        for outcome in ("process error", "no report", "missing file", "timeout"):
            with self.subTest(outcome=outcome), self.fake_scanner(outcome):
                with self.assertRaises((subprocess.CalledProcessError, FileNotFoundError, RuntimeError)):
                    scanner()
        summary = Path(os.environ["GITHUB_STEP_SUMMARY"]).read_text()
        self.assertIn("incomplete", summary)
        self.assertIn("Missing from scanner report", summary)
        self.assertIn("Timeout:", summary)
        self.assertIn("Scanner process failed.", summary)


if __name__ == "__main__":
    unittest.main()
