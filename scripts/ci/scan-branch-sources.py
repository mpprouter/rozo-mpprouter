"""Scan JS/TS at remote branch tips using trusted rules; never check out a target."""

from collections import Counter
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import sys

EXTENSIONS = {".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"}
# Exceeding a bound fails coverage instead of silently skipping files.
MAX_SOURCE = 4 * 1024 * 1024
MAX_CORPUS = 512 * 1024 * 1024
ERROR_TYPES = {"PartialParsing", "ParseError", "Timeout", "MatchingError", "OutOfMemory"}
OBJECT_ID = re.compile(r"[a-f0-9]{40}")
GIT = ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
       "-c", "protocol.allow=never", "--no-replace-objects"]


def git(*arguments):
    return subprocess.check_output([*GIT, *arguments], stderr=subprocess.DEVNULL)


def scan():
    heads = {}
    for line in git("for-each-ref", "--format=%(objectname) %(refname) %(symref)",
                    "refs/remotes/origin").decode().splitlines():
        oid, ref, symbolic = line.split(" ", 2)
        if not symbolic:
            if not OBJECT_ID.fullmatch(oid):
                raise ValueError("invalid branch commit")
            heads[ref] = oid
    if not heads:
        raise RuntimeError("no remote branch heads available")

    with tempfile.TemporaryDirectory() as temp:
        work = Path(temp)
        corpus = work / "source"
        corpus.mkdir()
        # Use trusted ignore settings. Static source files are the only data
        # extracted; no target-supplied configs, links, hooks or submodules.
        (corpus / ".semgrepignore").write_text("# All materialized source is in scope.\n")
        materialized = {}
        tip_sources = {}
        targets = {}
        total_bytes = 0
        for commit in sorted(set(heads.values())):
            tip_sources[commit] = set()
            entries = git("ls-tree", "-rlz", commit).split(b"\0")
            for entry in filter(None, entries):
                meta, raw_name = entry.split(b"\t", 1)
                mode, kind, oid, size = meta.decode().split()
                if mode not in ("100644", "100755") or kind != "blob":
                    continue
                name = os.fsdecode(raw_name)
                if Path(name).suffix.lower() not in EXTENSIONS:
                    continue
                identity = (name, oid)
                if identity in materialized:
                    tip_sources[commit].add(materialized[identity])
                    continue
                if not OBJECT_ID.fullmatch(oid) or any(p in ("", ".", "..", ".git") for p in name.split("/")):
                    raise ValueError("invalid Git tree entry")
                total_bytes += int(size)
                if int(size) > MAX_SOURCE or total_bytes > MAX_CORPUS:
                    raise RuntimeError("source scan resource limit exceeded; coverage incomplete")
                relative = Path(commit, name)
                # CE does not select .cts/.mts files even with TypeScript
                # rules. Give the unchanged bytes a TS filename for analysis.
                extension = Path(name).suffix.lower()
                if extension in {".cts", ".mts", ".cjs", ".mjs"}:
                    language_suffix = ".ts" if extension in {".cts", ".mts"} else ".js"
                    relative = Path("module-syntax", commit, name + language_suffix)
                materialized[identity] = relative.as_posix()
                tip_sources[commit].add(relative.as_posix())
                target = corpus / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                with target.open("xb") as output:
                    subprocess.run([*GIT, "cat-file", "blob", oid], stdout=output, stderr=subprocess.DEVNULL, check=True)
                targets[relative.as_posix()] = f"commit {commit}, blob {oid}"

        if not targets:
            raise RuntimeError("no JavaScript or TypeScript sources inventoried")
        report = work / "scan.json"
        rule_dir = Path(os.environ["RUNNER_TEMP"]) / "semgrep-rules"
        process = subprocess.run([
            "semgrep", "scan", "--disable-version-check", "--oss-only", "--config", str(rule_dir / "typescript.yaml"),
            "--config", str(rule_dir / "nodejs.yaml"),
            "--disable-nosem", "--no-git-ignore", "--metrics=off", "--max-target-bytes=0",
            "--quiet", "--json", "--output", str(report), ".",
        ], cwd=corpus, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        data = json.loads(report.read_text())
        scanned = {Path(path).as_posix() for path in data["paths"]["scanned"]}
        missing = set(targets) - scanned
        errors = data["errors"]
        findings = data["results"]
        if not isinstance(errors, list) or not isinstance(findings, list):
            raise ValueError("invalid scan report")
        incomplete = set(missing)
        unattributed = bool(process.returncode)
        details = []
        for error in errors:
            if not isinstance(error, dict):
                raise ValueError("invalid error record")
            name = Path(error.get("path") or "").as_posix()
            kind = error.get("type")
            if isinstance(kind, list):
                kind = kind[0] if kind else None
            if not isinstance(kind, str) or kind not in ERROR_TYPES:
                kind = "scanner error"
            if name in targets:
                incomplete.add(name)
                details.append(f"{kind}: {targets[name]}")
            else:
                unattributed = True
                details.append(f"{kind}: no inventoried source attributed")
        details.extend(f"Missing from scanner report: {targets[name]}" for name in sorted(missing))

        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
            print("## Branch source scan", file=summary)
            print(f"{len(heads)} branches, {len(set(heads.values()))} distinct tips, "
                  f"{len(targets)} unique path/blob pairs, {len(findings)} advisory findings, "
                  f"{len(errors)} scanner errors, {len(missing)} missing files.", file=summary)
            coverage = Counter()
            for sha in heads.values():
                sources = tip_sources[sha]
                label = "complete" if sources else "no JS/TS sources"
                if unattributed or sources.intersection(incomplete):
                    label = "incomplete"
                coverage[label] += 1
            for label, count in sorted(coverage.items()):
                print(f"{label}: {count} branches.", file=summary)
            for detail in sorted(set(details)):
                print(detail, file=summary)
            if process.returncode:
                print("Scanner process failed.", file=summary)
        if process.returncode or errors or missing:
            raise RuntimeError("Incomplete branch coverage")


if __name__ == "__main__":
    try:
        scan()
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError) as exc:
        sys.exit(f"Branch coverage incomplete ({type(exc).__name__}).")
