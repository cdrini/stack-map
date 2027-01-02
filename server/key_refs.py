"""Recompute `definition:` anchors that name a key in a YAML file rather
than a service in a compose file — see compose_refs.py for the other half.

Some entities aren't defined by a block of their own anywhere. A templated
deployment describes every workload it renders with the same few files, so
a line range in a template says almost nothing about any one of them; what
differs per workload is the *values* the template is rendered with. So the
durable coordinate here is a `(file, key path)` pair — `definedBy: { source,
file, key }` on the entity — and the line range it currently occupies is
derived from it, exactly as compose_refs derives one from a service name.

Where compose_refs can fetch from a public forge at runtime, this resolves
against a **local clone** and writes the result into the spec. The repository
holding these files may well be a private one, and a deployed map that had to
read it would need a credential to do so — an offline `update` keeps the
anchors current without the running service ever holding one. The cost is
that they go stale between runs, which is what `check` is for.

A source's `blobUrl` is a template rather than a known forge's URL shape, so
nothing here has to know which forge it is talking to (GitHub spells a line
range `#L10-L20`, GitLab `#L10-20`):

    definitionSources:
      - id: <source>
        ref: <branch, tag or sha to resolve against>
        blobUrl: https://<host>/<project>/-/blob/{ref}/{file}#L{start}-{end}

A block runs from its key line to the last line of its body, and takes in
the run of comments immediately above the key: in a values file that prose
*is* the definition, which is not true of the comments introducing a compose
service (hence the two conventions differing).

Usage, from this directory:

    uv run python key_refs.py keys --repo <clone> <file> [<key>]
    uv run python key_refs.py check --repo <clone>
    uv run python key_refs.py update --repo <clone>
"""

import argparse
import re
import sys
from dataclasses import dataclass
from pathlib import Path

import yaml

from compose_refs import LocalRepo

# `definedBy:` has to be a one-line flow mapping (the shape `filter: { type:
# [vm] }` already uses in the spec), so `update` can find the entity's
# anchor line without parsing — and rewrite the file as text, keeping the
# comments a YAML round trip would flatten.
DEFINED_BY_RE = re.compile(r"^(?P<indent>\s*)definedBy:\s*(?P<value>\{.*\})\s*$")
DEFINED_BY_KEY_RE = re.compile(r"^\s*definedBy:")
DEFINITION_RE = re.compile(r"^(?P<indent>\s*)definition:\s*(?P<url>\S+)\s*$")
ENTITY_ID_RE = re.compile(r"^\s*-\s+id:\s*(?P<id>\S+)\s*$")

# A mapping key at a known indent. Deliberately not "anything before a
# colon": only keys reachable by a `key:` path are addressable here.
KEY_NAME = r"[\w.-]+"


@dataclass(frozen=True)
class KeyBlock:
    """One key's line range in a YAML file, 1-based and inclusive."""

    start: int
    end: int
    # Half-open 0-based range of the key's body, for descending into it.
    body: tuple[int, int]


def _blank_or_comment(line: str) -> bool:
    stripped = line.strip()
    return not stripped or stripped.startswith("#")


def _indent(line: str) -> int:
    return len(line) - len(line.lstrip())


def children(lines: list[str], start: int, stop: int) -> dict[str, KeyBlock]:
    """Every mapping key directly inside a window, keyed by name.

    Line-oriented, for the same reason compose_refs' service parsing is:
    the ranges have to include a block's own comments, which YAML node
    marks can't express. Safe against string content, since a block
    scalar's lines are always indented deeper than the key they hang off.
    """
    indents = [_indent(line) for line in lines[start:stop] if not _blank_or_comment(line)]
    if not indents:
        return {}
    level = min(indents)
    key_re = re.compile(rf"^ {{{level}}}(?P<name>{KEY_NAME}):(?:\s.*)?$")

    blocks: dict[str, KeyBlock] = {}
    for i in range(start, stop):
        match = key_re.match(lines[i])
        if not match:
            continue
        # A sibling key, or anything shallower, ends the block; a list item
        # at this same indent does not, since a sequence value is written
        # flush with the key it belongs to as often as indented under it.
        end = stop
        for j in range(i + 1, stop):
            if _blank_or_comment(lines[j]):
                continue
            if _indent(lines[j]) < level or key_re.match(lines[j]):
                end = j
                break
        body = (i + 1, end)
        while end > i + 1 and _blank_or_comment(lines[end - 1]):
            end -= 1
        # The comments directly above a key document it, so they're part of
        # what "where is this defined" should show. A blank line ends the
        # run, which is what separates a key's own prose from the previous
        # block's trailing remarks.
        first = i
        while first > start and lines[first - 1].strip().startswith("#"):
            first -= 1
        blocks[match.group("name")] = KeyBlock(start=first + 1, end=end, body=body)
    return blocks


def find_key(text: str, key_path: str) -> KeyBlock | None:
    """The block one dotted key path names, or None if nothing is there."""
    lines = text.splitlines()
    window = (0, len(lines))
    block = None
    for name in key_path.split("."):
        block = children(lines, *window).get(name)
        if block is None:
            return None
        window = block.body
    return block


@dataclass(frozen=True)
class Source:
    """A repository `definedBy:` entries point into, and its URL shape."""

    id: str
    ref: str
    blob_url: str

    def url(self, ref: str, file: str, block: KeyBlock) -> str:
        return self.blob_url.format(ref=ref, file=file, start=block.start, end=block.end)

    @property
    def url_re(self) -> re.Pattern:
        """`blob_url` read backwards, to tell an anchor that has drifted
        from one that only needs re-pinning. A URL that doesn't match at all
        (hand-written, or written against an older template) is simply
        replaced.
        """
        pattern = re.escape(self.blob_url)
        for name, group in (
            ("ref", r"(?P<ref>[^/\s]+)"),
            ("file", r"(?P<file>[^#\s]+)"),
            ("start", r"(?P<start>\d+)"),
            ("end", r"(?P<end>\d+)"),
        ):
            pattern = pattern.replace(re.escape("{" + name + "}"), group)
        return re.compile(f"^{pattern}$")


def read_sources(spec_text: str) -> dict[str, Source]:
    doc = yaml.safe_load(spec_text) or {}
    return {
        entry["id"]: Source(id=entry["id"], ref=entry["ref"], blob_url=entry["blobUrl"])
        for entry in doc.get("definitionSources") or []
    }


@dataclass
class Anchor:
    """One `definedBy:` in the spec, and what its `definition:` should say."""

    entity: str
    source: Source
    file: str
    key: str
    defined_by_line: int  # 1-based, into the spec file
    definition_line: int | None  # None when the entity has no `definition:` yet
    old_url: str | None
    block: KeyBlock | None
    # The ref the URL should name, or None to leave whatever it already says.
    target_ref: str | None

    @property
    def old_anchor(self) -> str:
        match = self.old_url and self.source.url_re.match(self.old_url)
        return f"L{match.group('start')}-{match.group('end')}" if match else "?"

    @property
    def new_anchor(self) -> str:
        return f"L{self.block.start}-{self.block.end}" if self.block else "?"

    @property
    def status(self) -> str:
        if self.block is None:
            return "unresolved"
        if self.old_url is None:
            return "missing"
        match = self.source.url_re.match(self.old_url)
        if not match or (int(match.group("start")), int(match.group("end"))) != (
            self.block.start,
            self.block.end,
        ):
            return "drift"
        if self.target_ref and self.target_ref != match.group("ref"):
            return "repin"
        return "ok"

    @property
    def url(self) -> str:
        ref = self.target_ref
        if ref is None:
            match = self.old_url and self.source.url_re.match(self.old_url)
            ref = match.group("ref") if match else self.source.ref
        return self.source.url(ref, self.file, self.block)


class Clones:
    """The local clones `definedBy:` sources are resolved against.

    Sources are named per `definitionSources:` entry rather than per
    repository, since two of them can be the same repository read at
    different refs — so `--repo` takes either one path for all of them or
    `<source>=<path>` pairs, the way a per-source override is spelled
    elsewhere (see env.py's STACKMAP_PROMETHEUS_URL_OVERRIDES).
    """

    def __init__(self, repos: list[str]):
        self.default: Path | None = None
        self.by_source: dict[str, Path] = {}
        for entry in repos:
            source, sep, raw = entry.partition("=")
            if sep:
                self.by_source[source.strip()] = Path(raw.strip()).expanduser()
            else:
                self.default = Path(entry).expanduser()
        self._resolved: dict[str, tuple[LocalRepo, str]] = {}

    def get(self, source: Source) -> tuple[LocalRepo, str] | None:
        """That source's clone and the sha its `ref` resolves to, read once."""
        if source.id in self._resolved:
            return self._resolved[source.id]
        path = self.by_source.get(source.id, self.default)
        if path is None:
            return None
        if not (path / ".git").exists():
            sys.exit(f"not a git clone: {path}")
        repo = LocalRepo(path)
        self._resolved[source.id] = (repo, repo.resolve(source.ref))
        return self._resolved[source.id]


class Files:
    """Files read out of a clone at one sha, read at most once each."""

    def __init__(self):
        self._cache: dict[tuple[str, str, str], str] = {}

    def read(self, repo: LocalRepo, sha: str, path: str) -> str:
        key = (str(repo), sha, path)
        if key not in self._cache:
            self._cache[key] = repo.read(sha, path)
        return self._cache[key]


def read_anchors(spec_text: str, clones: Clones, pin: bool = True) -> list[Anchor]:
    """Every `definedBy:` in the spec, resolved against its source's clone.

    The spec is walked as text rather than parsed as YAML, since `update`
    rewrites it in place and a YAML round trip would flatten the comments
    carrying most of its documentation.
    """
    sources = read_sources(spec_text)
    files = Files()
    lines = spec_text.splitlines()

    # Each entity's own `definedBy:`/`definition:` lines, so a rewrite lands
    # on the right one of the many the spec holds.
    entities: list[tuple[str, int | None, int | None]] = []
    entity, defined_by, definition = "", None, None
    for i, line in enumerate(lines, start=1):
        if ENTITY_ID_RE.match(line):
            entities.append((entity, defined_by, definition))
            entity, defined_by, definition = ENTITY_ID_RE.match(line).group("id"), None, None
        elif DEFINED_BY_KEY_RE.match(line):
            if not DEFINED_BY_RE.match(line):
                sys.exit(
                    f"{entity or '<top level>'}: line {i}'s `definedBy:` must be a one-line "
                    "flow mapping, e.g. `definedBy: { source: s, file: f.yaml, key: k }`"
                )
            defined_by = i
        elif DEFINITION_RE.match(line):
            definition = i
    entities.append((entity, defined_by, definition))

    anchors = []
    for entity, defined_by, definition in entities:
        if defined_by is None:
            continue
        spec = yaml.safe_load(DEFINED_BY_RE.match(lines[defined_by - 1]).group("value"))
        source = sources.get(spec["source"])
        if source is None:
            sys.exit(f"{entity}: no `definitionSources:` entry with id {spec['source']}")
        resolved = clones.get(source)
        block = None
        if resolved is not None:
            repo, sha = resolved
            block = find_key(files.read(repo, sha, spec["file"]), spec["key"])
        anchors.append(
            Anchor(
                entity=entity,
                source=source,
                file=spec["file"],
                key=spec["key"],
                defined_by_line=defined_by,
                definition_line=definition,
                old_url=DEFINITION_RE.match(lines[definition - 1]).group("url") if definition else None,
                block=block,
                target_ref=resolved[1] if (pin and resolved) else None,
            )
        )
    return anchors


def rewrite_anchors(spec_text: str, anchors: list[Anchor]) -> str:
    """The spec with every resolvable anchor's `definition:` brought current.

    An entity that has none yet gets one written directly under its
    `definedBy:`, so the derived line sits next to the durable coordinate it
    came from. Anchors that resolve to no key are left exactly as they were
    rather than guessed at.
    """
    lines = spec_text.splitlines(keepends=True)
    ending = "\r\n" if lines and lines[0].endswith("\r\n") else "\n"
    # Back to front, so an insertion doesn't move the lines still to be done.
    for anchor in sorted(anchors, key=lambda a: a.defined_by_line, reverse=True):
        if anchor.status in ("ok", "unresolved"):
            continue
        if anchor.definition_line is not None:
            index = anchor.definition_line - 1
            indent = DEFINITION_RE.match(lines[index]).group("indent")
            lines[index] = f"{indent}definition: {anchor.url}{ending}"
        else:
            index = anchor.defined_by_line
            indent = DEFINED_BY_RE.match(lines[index - 1]).group("indent")
            lines.insert(index, f"{indent}definition: {anchor.url}{ending}")
    return "".join(lines)


def spec_path(args: argparse.Namespace) -> Path:
    if args.spec:
        return Path(args.spec).expanduser()
    from env import get_env

    return get_env().STACKMAP_SPEC_PATH


def pick_source(spec_text: str, wanted: str | None) -> Source:
    sources = read_sources(spec_text)
    if not sources:
        sys.exit("the spec declares no `definitionSources:`")
    if wanted:
        if wanted not in sources:
            sys.exit(f"no `definitionSources:` entry with id {wanted}")
        return sources[wanted]
    if len(sources) > 1:
        sys.exit(f"--source is one of: {', '.join(sorted(sources))}")
    return next(iter(sources.values()))


def cmd_keys(args: argparse.Namespace) -> int:
    text = spec_path(args).read_text()
    source = pick_source(text, args.source)
    clones = Clones(args.repo)
    resolved = clones.get(source)
    if resolved is None:
        sys.exit(f"--repo names no clone for source {source.id}")
    repo, sha = resolved
    print(f"{repo} @ {sha} ({source.ref}, {repo.describe(sha)})")
    print(f"{args.file}{':' + args.key if args.key else ''}\n")

    file_text = Files().read(repo, sha, args.file)
    lines = file_text.splitlines()
    window = (0, len(lines))
    if args.key:
        block = find_key(file_text, args.key)
        if block is None:
            sys.exit(f"no such key: {args.key}")
        window = block.body
    for name, block in children(lines, *window).items():
        print(f"  {name:36} L{block.start}-{block.end}")
    return 0


def _report(anchors: list[Anchor]) -> None:
    width = max((len(a.entity) for a in anchors), default=0)
    flags = {
        "ok": "",
        "drift": "  DRIFT",
        "repin": "  REPIN",
        "missing": "  NO ANCHOR YET",
        "unresolved": "  NO SUCH KEY",
    }
    for anchor in anchors:
        print(
            f"  {anchor.entity:{width}}  {anchor.file:34}  {anchor.key:24}"
            f"  {anchor.old_anchor:12} -> {anchor.new_anchor:12}{flags[anchor.status]}"
        )
    counts = {status: 0 for status in flags}
    for anchor in anchors:
        counts[anchor.status] += 1
    print(
        f"\n{len(anchors)} anchors: {counts['ok']} ok, {counts['drift']} drifted, "
        f"{counts['repin']} to re-pin, {counts['missing']} missing, "
        f"{counts['unresolved']} unresolved"
    )


def cmd_check(args: argparse.Namespace) -> int:
    path = spec_path(args)
    anchors = read_anchors(path.read_text(), Clones(args.repo), args.pin)
    print(f"spec: {path}\n")
    _report(anchors)
    return 1 if any(a.status != "ok" for a in anchors) else 0


def cmd_update(args: argparse.Namespace) -> int:
    path = spec_path(args)
    text = path.read_text()
    anchors = read_anchors(text, Clones(args.repo), args.pin)
    print(f"spec: {path}\n")
    _report(anchors)

    rewritten = sum(1 for a in anchors if a.status not in ("ok", "unresolved"))
    if not rewritten:
        print("\nnothing to rewrite")
        return 0
    path.write_text(rewrite_anchors(text, anchors))
    print(f"\nrewrote {rewritten} definition line(s) in {path}")
    if any(a.status == "unresolved" for a in anchors):
        print("left unresolved anchors alone — check whether those keys were renamed")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument(
        "--repo",
        action="append",
        default=[],
        metavar="[SOURCE=]PATH",
        help="local clone to resolve against — one path for every source, or "
        "`<source>=<path>` (repeatable) when they're different repositories",
    )
    parser.add_argument(
        "--spec",
        help="path to stack.yaml; defaults to STACKMAP_SPEC_PATH (see env.py)",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    keys = subparsers.add_parser(
        "keys", help="list the keys one level of a file holds, with their line ranges"
    )
    keys.add_argument("file", help="path within the source repository")
    keys.add_argument("key", nargs="?", help="dotted key path to list inside of")
    keys.add_argument("--source", help="which `definitionSources:` entry to read from")
    keys.set_defaults(func=cmd_keys)

    check = subparsers.add_parser(
        "check", help="report which of the spec's key anchors have gone stale"
    )
    check.set_defaults(func=cmd_check)

    update = subparsers.add_parser("update", help="rewrite the spec's key anchors in place")
    for subparser in (check, update):
        subparser.add_argument(
            "--pin",
            action=argparse.BooleanOptionalAction,
            default=True,
            help="write the resolved sha into the URL instead of a branch name, so "
            "anchors stay correct rather than being right only until the next edit "
            "(default: --pin)",
        )
    update.set_defaults(func=cmd_update)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
