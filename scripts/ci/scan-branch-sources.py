"""Scan JS/TS at remote branch tips using trusted rules; never check out a target."""

import html
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

EXTENSIONS = {".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"}
# Exceeding a bound fails coverage instead of silently skipping files.
MAX_SOURCE = 4 * 1024 * 1024
MAX_CORPUS = 512 * 1024 * 1024
OBJECT_ID = re.compile(r"[a-f0-9]{40}")
GIT = ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
       "-c", "protocol.allow=never", "--no-replace-objects"]


def git(*arguments):
    return subprocess.check_output([*GIT, *arguments])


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
                    subprocess.run([*GIT, "cat-file", "blob", oid], stdout=output, check=True)
                targets[relative.as_posix()] = f"{commit}/{name}"

        if not targets:
            raise RuntimeError("no JavaScript or TypeScript sources inventoried")
        report = work / "scan.json"
        subprocess.run([
            "semgrep", "scan", "--config", "p/typescript", "--config", "p/nodejs",
            "--disable-nosem", "--no-git-ignore", "--metrics=off", "--max-target-bytes=0",
            "--quiet", "--json", "--output", str(report), ".",
        ], cwd=corpus, check=True)
        data = json.loads(report.read_text())
        scanned = {Path(path).as_posix() for path in data["paths"]["scanned"]}
        missing = set(targets) - scanned
        errors = data["errors"]
        findings = data["results"]
        if not isinstance(errors, list) or not isinstance(findings, list):
            raise ValueError("invalid scan report")
        incomplete = set(missing)
        unattributed = False
        details = []
        for error in errors:
            name = Path(error.get("path") or "").as_posix()
            kind = error.get("type")
            if isinstance(kind, list):
                kind = kind[0] if kind else None
            if not isinstance(kind, str) or not re.fullmatch(r"[A-Za-z0-9_ -]+", kind):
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
            print("<details><summary>Branch inventory</summary><pre>", file=summary)
            for ref, sha in sorted(heads.items()):
                sources = tip_sources[sha]
                label = "scanned" if sources else "no JS/TS sources"
                if unattributed or sources.intersection(incomplete):
                    label = "incomplete"
                print(f"{sha} {html.escape(ref)} {label}", file=summary)
            print("</pre></details>", file=summary)
            for detail in details:
                print(f"<pre>{html.escape(detail)}</pre>", file=summary)
            for result in findings[:50]:
                # Avoid source lines, matched values and arbitrary rule messages.
                name = Path(result["path"]).as_posix()
                if name not in targets:
                    raise ValueError("finding outside inventoried source")
                location = f"{targets[name]}:{int(result['start']['line'])} ({result['check_id']})"
                print(f"<pre>{html.escape(location)}</pre>", file=summary)
        if errors or missing:
            raise RuntimeError(f"Incomplete scan: {len(errors)} scanner errors; {len(missing)} missing files")


if __name__ == "__main__":
    scan()
