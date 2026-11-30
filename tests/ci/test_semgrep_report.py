"""Exercise the default-tree summary with synthetic Semgrep reports."""
import os
from pathlib import Path
import subprocess
import tempfile
import textwrap
import unittest


ROOT = Path(__file__).resolve().parents[2]
STEP = (ROOT / ".github/workflows/security-semgrep.yml").read_text().split(
    "- name: Scan TypeScript, Node.js, and secrets", 1
)[1].split("        run: |\n", 1)[1]


class SemgrepReport(unittest.TestCase):
    def test_recovery_scans_only_sources_and_keeps_valid_failure_report(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repo = root / "repo"
            repo.mkdir()
            git = ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
                   "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"]
            subprocess.run([*git, "init", "-q", "--template="], cwd=repo, check=True)
            (repo / "source.ts").write_text("export const answer = 42\n")
            subprocess.run([*git, "add", "."], cwd=repo, check=True)
            subprocess.run([*git, "commit", "-qm", "fixture"], cwd=repo, check=True)
            scanner = root / "semgrep"
            scanner.write_text(textwrap.dedent("""\
                #!/usr/bin/env python3
                import json, os, sys
                from pathlib import Path
                args = sys.argv[1:]
                primary = Path.cwd().name == "repo"
                targets = [] if primary else args[args.index("--") + 1:]
                if not primary and targets != ["0.ts"]:
                    sys.exit(5)
                errors = [{"type": "PartialParsing"}] if primary else []
                report = {"paths": {"scanned": targets}, "results": [], "errors": errors}
                Path(args[args.index("--output") + 1]).write_text(json.dumps(report))
                sys.exit(2 if primary else 0)
                """))
            scanner.chmod(0o700)
            env = {**os.environ, "PATH": str(root) + os.pathsep + os.environ["PATH"],
                   "RUNNER_TEMP": tmp, "GITHUB_STEP_SUMMARY": str(root / "summary"), "PR_BASE": ""}
            cmd = subprocess.run(["sh", "-c", textwrap.dedent(STEP)], cwd=repo, env=env,
                                 text=True, capture_output=True)
            self.assertNotEqual(cmd.returncode, 0)
            self.assertIn("Files scanned: 1. Advisory findings: 0. Scanner errors: 1. Missing sources: 0.", cmd.stdout)
            self.assertIn("PartialParsing: 1.", cmd.stdout)
            self.assertIn("Primary scan: scanner process failed.", cmd.stdout)


if __name__ == "__main__":
    unittest.main()
