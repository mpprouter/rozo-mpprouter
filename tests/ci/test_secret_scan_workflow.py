"""Exercise the workflow's shell error propagation with a synthetic scanner."""
import os
from pathlib import Path
import subprocess
import tempfile
import textwrap
import unittest


ROOT = Path(__file__).resolve().parents[2]


class SecretScan(unittest.TestCase):
    def test_only_completed_reports_are_advisory(self):
        workflow = (ROOT / ".github/workflows/secret-scan.yml").read_text()
        step = workflow.split("- name: Scan commit range (report-only)", 1)[1]
        script = textwrap.dedent(step.split("        run: |\n", 1)[1])
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            git = work / "git"
            git.write_text('#!/bin/sh\nexit 0\n')
            git.chmod(0o700)
            (work / ".github").mkdir()
            (work / ".github/gitleaks.toml").write_text("# fixture\n")
            fake = work / "gitleaks"
            fake.write_text(
                '#!/bin/sh\n'
                'case "$CASE" in\n'
                '  failure) exit 2 ;;\n'
                '  missing) exit 0 ;;\n'
                '  hidden-error) echo "error" >&2; echo "[]" > "$RUNNER_TEMP/gitleaks.json" ;;\n'
                '  invalid) echo "{}" > "$RUNNER_TEMP/gitleaks.json" ;;\n'
                '  completed) echo "[]" > "$RUNNER_TEMP/gitleaks.json" ;;\n'
                '  finding) echo \'[{"RuleID":"fixture","File":"a.js","StartLine":3,"Commit":"0123456789"}]\' > "$RUNNER_TEMP/gitleaks.json" ;;\n'
                'esac\n'
            )
            fake.chmod(0o700)
            for case in ("failure", "missing", "hidden-error", "invalid", "completed", "finding"):
                with self.subTest(case=case):
                    (work / "gitleaks.json").unlink(missing_ok=True)
                    env = {**os.environ, "RUNNER_TEMP": tmp, "GITHUB_STEP_SUMMARY": str(work / "summary"),
                           "PATH": tmp + os.pathsep + os.environ["PATH"],
                           "CASE": case, "EVENT": "push", "PUSH_BEFORE": "", "PUSH_AFTER": "a" * 40,
                           "GITLEAKS_VERSION": "fixture", "GITLEAKS_SHA256": "f" * 64}
                    result = subprocess.run(["bash", "-c", script], cwd=work, env=env, capture_output=True)
                    self.assertEqual(result.returncode == 0, case in ("finding", "completed"))
                    if case == "finding":
                        self.assertNotIn("a.js", (work / "summary").read_text())
                        self.assertFalse((work / "gitleaks.json").exists())


if __name__ == "__main__":
    unittest.main()
