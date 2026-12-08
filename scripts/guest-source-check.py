"""Validate the filtered text snapshot inside the offline Gemini guest."""

import hashlib
import json
import sys
import warnings
import xml.etree.ElementTree as xml
from collections import Counter
from pathlib import Path


def invalid_constant(_):
    raise ValueError("nonstandard JSON number")


def check(path):
    text = path.read_bytes().decode("utf-8-sig")
    if "\x00" in text:
        raise ValueError("NUL in text file")
    if any(line.startswith(("<<<<<<< ", ">>>>>>> ")) for line in text.splitlines()):
        raise ValueError("unresolved merge marker")
    suffix = path.suffix.lower()
    if suffix == ".py":
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            compile(text, str(path), "exec", dont_inherit=True)
        return "python"
    if suffix == ".json" and not path.name.startswith(("tsconfig.", "jsconfig.")) and path.name != "deno.json":
        json.loads(text, parse_constant=invalid_constant)
        return "json"
    if suffix in (".jsonl", ".ndjson"):
        for line in text.splitlines():
            if line.strip():
                json.loads(line, parse_constant=invalid_constant)
        return "json-lines"
    if suffix == ".toml":
        import tomllib

        tomllib.loads(text)
        return "toml"
    if suffix in (".xml", ".svg", ".xhtml"):
        xml.fromstring(text)
        return "xml"
    return "text-only"


def main():
    requested = set(sys.argv[1:])
    matched = set()
    counts = Counter()
    failures = 0
    for path in sorted(Path(".").rglob("*")):
        if not path.is_file():
            continue
        digest = hashlib.sha256(path.as_posix().encode("utf-8")).hexdigest()
        if requested and digest not in requested:
            continue
        matched.add(digest)
        try:
            counts[check(path)] += 1
        except (ValueError, SyntaxError, xml.ParseError, RecursionError, OSError) as error:
            failures += 1
            if failures <= 16:
                detail = type(error).__name__
                if type(error) is ValueError and str(error) in ("unresolved merge marker", "NUL in text file", "nonstandard JSON number"):
                    detail = str(error)
                lineno = getattr(error, "lineno", None)
                if lineno:
                    detail += f" at line {lineno}"
                print(f"{path}: {detail}")
    if requested - matched or not matched:
        print("Source check did not receive all requested candidate files, or the snapshot contains no files.")
        return 1
    print(f"Source check: {len(matched)} file(s), {failures} failure(s). "
          f"Passing checks: {dict(sorted(counts.items()))}. "
          "text-only checks UTF-8 and conflict markers; this preset does not run project tests.")
    return int(failures > 0)


if __name__ == "__main__":
    sys.exit(main())
