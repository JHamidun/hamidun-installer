#!/usr/bin/env python3
"""Convert a Hermes SKILL.md tree into the OpenClaw-native ``~/.openclaw/skills`` layout.

Hermes (NousResearch/hermes-agent) and OpenClaw (openclaw/openclaw) both describe a skill as a
directory with ``SKILL.md`` (YAML frontmatter + Markdown body) plus optional support directories
(``scripts/``, ``references/``, ``assets/``, ``templates/``). The schemas differ, so the conversion is a
deterministic mapping (no network, no model calls, stable output for the same input):

  Hermes                                         OpenClaw
  ---------------------------------------------  -----------------------------------------------------
  name                                           name  (slug [a-z0-9-], <= 64 chars, == directory name)
  description                                    description  (one line, <= 160 chars, JSON-quoted)
  platforms: [macos, linux, windows]             metadata.openclaw.os: [darwin, linux, win32]
  prerequisites.commands                         metadata.openclaw.requires.bins
  prerequisites.env / required_environment_...   metadata.openclaw.requires.env (+ primaryEnv if single)
  homepage / repository (http/https)             homepage
  metadata.hermes.{tags, related_skills}         dropped (kept out of the OpenClaw frontmatter)
  environments: only [kanban, s6]                skipped (Hermes-internal runtime skills)
  body: scripts/..., references/..., ...         {baseDir}/scripts/..., {baseDir}/references/...
  body: HERMES_HOME                              OPENCLAW_STATE_DIR
  body: ~/.hermes/skills/                        ~/.openclaw/skills/
  support dirs                                   copied verbatim, executable bit preserved

Skipped on purpose: Hermes-only skills (denylist) and names OpenClaw already ships as bundled skills
(``--override-bundled`` converts them anyway).

The converter validates all input roots before writing. It refuses symbolic links, junctions and
multiply linked files. It skips private skill and agent-profile directories during discovery and
refuses them as source roots. All destination ancestors are checked before cleanup.

Usage:
  python tools/convert-hermes-to-openclaw-skills.py --src <hermes-skills> --dst <openclaw-skills>
  python tools/convert-hermes-to-openclaw-skills.py --src <dir> --dst <dir> --report report.json
  python tools/convert-hermes-to-openclaw-skills.py --self-test

Exit codes: 0 - clean (no errors); 1 - at least one skill failed to convert or the self-test failed;
2 - bad arguments.  The JSON report goes to stdout (and to ``--report`` if given).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import stat
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path
from typing import Any

CONVERTER_VERSION = "1.0.0"
OPENCLAW_TARGET = "2026.11.12"
HERMES_SOURCE = "0.23.5"

OS_MAP = {"macos": "darwin", "darwin": "darwin", "mac": "darwin", "osx": "darwin",
          "windows": "win32", "win32": "win32", "win": "win32", "linux": "linux"}
ALL_OS = {"darwin", "linux", "win32"}

# Hermes-internal skills that have no meaning inside OpenClaw.
HERMES_ONLY_DENYLIST = frozenset({
    "hermes-agent",
    "hermes-agent-skill-authoring",
    "hermes-s6-container-supervision",
    "inspecting-hermes-desktop-dom",
})

# Skills OpenClaw v2026.11.12 already ships (a same-named managed skill only produces override warnings).
OPENCLAW_BUNDLED_COLLISIONS = frozenset({
    "1password", "apple-notes", "apple-reminders", "blogwatcher", "github",
    "himalaya", "mcporter", "node-inspect-debugger", "obsidian", "openhue",
    "python-debugpy", "skill-creator", "songsee", "spike", "xurl",
})

# Hermes runtime environments that only exist inside Hermes itself.
HERMES_INTERNAL_ENVIRONMENTS = frozenset({"kanban", "s6"})

EXCLUDED_DIRS = frozenset({
    ".git", ".github", ".hub", ".archive", ".curator_backups", ".locks",
    ".hermes-dist", ".venv", "venv", "node_modules", "__pycache__",
})
# Never ship the owner's private skills, whatever the caller points --src at.
FORBIDDEN_SOURCE_PARTS = frozenset({"private-skills", "ccpack", "ccpack-mp", ".hermes", ".claude", ".openclaw"})
SUPPORT_DIRS = ("scripts", "references", "assets", "templates")
EXECUTABLE_SUFFIXES = (".sh", ".bash", ".zsh", ".py", ".rb", ".pl", ".js", ".mjs", ".command")

MAX_SKILL_CHARS = 100_000          # Hermes MAX_SKILL_CONTENT_CHARS
MAX_DESCRIPTION = 160              # OpenClaw: single line, <= 160 chars
MAX_NAME = 64
MAX_DEPTH = 6                      # OpenClaw scans grouped skill directories up to 6 levels deep

CATEGORY_EMOJI = {
    "apple": "\U0001F34E", "autonomous-ai-agents": "\U0001F916", "creative": "\U0001F3A8",
    "devops": "⚙️", "email": "\U0001F4E7", "finance": "\U0001F4B9", "media": "\U0001F3AC",
    "note-taking": "\U0001F4DD", "productivity": "⚡", "research": "\U0001F52C",
    "security": "\U0001F6E1️", "social-media": "\U0001F4F1", "software-development": "\U0001F4BB",
    "web": "\U0001F310", "web-development": "\U0001F310", "mcp": "\U0001F50C",
}

_ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_BIN_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._+-]*$")
_API_KEY_RE = re.compile(r"(?:_API_KEY|_TOKEN|_SECRET|_KEY|_PAT)$")


class SkillError(Exception):
    """Unsafe input, output, or skill contents."""


# --------------------------------------------------------------------------------------------------------
# Frontmatter parsing. PyYAML is used when it is installed; otherwise a small parser handles the subset
# Hermes skills actually use (scalars, quoted strings, flow and block lists, nested maps, folded blocks),
# so the converter and its self-test run on a stock Python without extra packages.
# HM_SKILLS_BUILTIN_YAML=1 forces the built-in parser (used to test both backends).
# --------------------------------------------------------------------------------------------------------
def _strip_comment(value: str) -> str:
    out = []
    quote = ""
    for i, ch in enumerate(value):
        if quote:
            out.append(ch)
            if ch == quote and (quote == "'" or value[i - 1] != "\\"):
                quote = ""
            continue
        if ch in "'\"":
            quote = ch
            out.append(ch)
            continue
        if ch == "#" and (i == 0 or value[i - 1] in " \t"):
            break
        out.append(ch)
    return "".join(out).rstrip()


def _parse_scalar(raw: str) -> Any:
    v = raw.strip()
    if v == "":
        return ""
    if len(v) >= 2 and v[0] == v[-1] == '"':
        try:
            return json.loads(v)
        except ValueError:
            return v[1:-1]
    if len(v) >= 2 and v[0] == v[-1] == "'":
        return v[1:-1].replace("''", "'")
    if v.startswith("{") and v.endswith("}"):
        try:
            return json.loads(v)          # OpenClaw writes metadata as one-line JSON
        except ValueError:
            return v
    if v.startswith("[") and v.endswith("]"):
        return _split_flow(v[1:-1])
    low = v.lower()
    if low in ("true", "yes"):
        return True
    if low in ("false", "no"):
        return False
    if low in ("null", "~"):
        return None
    return v


def _split_flow(inner: str) -> list[Any]:
    items: list[str] = []
    depth = 0
    quote = ""
    cur = ""
    for ch in inner:
        if quote:
            cur += ch
            if ch == quote:
                quote = ""
            continue
        if ch in "'\"":
            quote = ch
            cur += ch
        elif ch in "[{":
            depth += 1
            cur += ch
        elif ch in "]}":
            depth -= 1
            cur += ch
        elif ch == "," and depth == 0:
            items.append(cur)
            cur = ""
        else:
            cur += ch
    if cur.strip():
        items.append(cur)
    return [_parse_scalar(i) for i in items if i.strip()]


_KEY_RE = re.compile(r"^([A-Za-z0-9_.\-]+):(?:\s+(.*))?$")


def _mini_yaml(text: str) -> dict[str, Any]:
    lines = text.replace("\t", "  ").splitlines()

    def indent_of(line: str) -> int:
        return len(line) - len(line.lstrip(" "))

    def parse_block(start: int, indent: int) -> tuple[Any, int]:
        i = start
        result: Any = None
        while i < len(lines):
            raw = lines[i]
            if not raw.strip() or raw.lstrip().startswith("#"):
                i += 1
                continue
            ind = indent_of(raw)
            if ind < indent:
                break
            stripped = raw.strip()
            if stripped.startswith("- ") or stripped == "-":
                if result is None:
                    result = []
                if not isinstance(result, list):
                    break
                item = _strip_comment(stripped[1:].strip())
                if item == "":
                    child, i = parse_block(i + 1, ind + 1)
                    result.append(child)
                    continue
                m = _KEY_RE.match(item)
                if m and not item.startswith(("'", '"')):
                    entry: dict[str, Any] = {m.group(1): _parse_scalar(m.group(2) or "")}
                    child, j = parse_block(i + 1, ind + 2)
                    if isinstance(child, dict):
                        entry.update(child)
                    result.append(entry)
                    i = j
                    continue
                result.append(_parse_scalar(item))
                i += 1
                continue
            m = _KEY_RE.match(stripped)
            if not m:
                i += 1
                continue
            if result is None:
                result = {}
            if not isinstance(result, dict):
                break
            key = m.group(1)
            val = _strip_comment(m.group(2) or "")
            if val in ("|", ">", "|-", ">-", "|+", ">+"):
                folded = val.startswith(">")
                buf: list[str] = []
                i += 1
                while i < len(lines) and (not lines[i].strip() or indent_of(lines[i]) > ind):
                    buf.append(lines[i].strip())
                    i += 1
                result[key] = (" " if folded else "\n").join(b for b in buf if b or not folded).strip()
                continue
            if val == "":
                child, j = parse_block(i + 1, ind + 1)
                result[key] = child if child is not None else ""
                i = j
                continue
            result[key] = _parse_scalar(val)
            i += 1
        return result, i

    parsed, _ = parse_block(0, 0)
    return parsed if isinstance(parsed, dict) else {}


def _have_pyyaml() -> bool:
    if os.environ.get("HM_SKILLS_BUILTIN_YAML") == "1":
        return False
    try:
        import yaml  # type: ignore  # noqa: F401
        return True
    except ImportError:
        return False


def load_yaml(text: str) -> dict[str, Any]:
    if not _have_pyyaml():
        return _mini_yaml(text)
    import yaml  # type: ignore
    try:
        parsed = yaml.safe_load(text)
    except Exception as exc:  # malformed YAML is a per-skill error, not a crash
        raise SkillError("invalid YAML frontmatter: %s" % str(exc).splitlines()[0]) from None
    return parsed if isinstance(parsed, dict) else {}


def parse_frontmatter(text: str) -> tuple[dict[str, Any], str]:
    text = text.lstrip("﻿")
    if not text.startswith("---"):
        return {}, text
    m = re.search(r"\r?\n---[ \t]*(?:\r?\n|$)", text[3:])
    if not m:
        return {}, text
    raw_yaml = text[3:3 + m.start()]
    body = text[3 + m.end():]
    return load_yaml(raw_yaml), body


# --------------------------------------------------------------------------------------------------------
# Field mapping
# --------------------------------------------------------------------------------------------------------
def slugify(value: Any) -> str:
    s = re.sub(r"[^a-z0-9-]+", "-", str(value).lower().strip()).strip("-")
    return re.sub(r"-{2,}", "-", s)[:MAX_NAME].strip("-")


def as_list(value: Any) -> list[Any]:
    if value is None or value == "":
        return []
    if isinstance(value, (list, tuple)):
        return list(value)
    return [value]


def clean_description(raw: Any, name: str) -> str:
    desc = re.sub(r"\s+", " ", str(raw or "")).strip()
    if not desc:
        desc = "Adapted Hermes skill: %s" % name
    if len(desc) > MAX_DESCRIPTION:
        desc = desc[:MAX_DESCRIPTION - 3].rstrip(" ,;:-") + "..."
    return desc


_SUPPORT_ALT = "|".join(SUPPORT_DIRS)
# A relative support path: not already prefixed by a word char, "/", "{", "}", "." or "-" (so
# {baseDir}/scripts/x, src/scripts/x, my-scripts/x and URLs stay as they are), optionally written ./scripts/x.
_SUPPORT_PATH_RE = re.compile(
    r"(?<![\w/{}.\-])(?:\./)?((?:%s)/[A-Za-z0-9_.\-/]*[A-Za-z0-9_\-])" % _SUPPORT_ALT)
_BODY_REPLACEMENTS = (
    (re.compile(r"`skill_view\([^)`]*\)`"), "read the referenced file under `{baseDir}/`"),
    (re.compile(r"\$\{HERMES_HOME(?::-[^}]*)?\}/skills"), "~/.openclaw/skills"),
    (re.compile(r"\$HERMES_HOME/skills"), "~/.openclaw/skills"),
    (re.compile(r"\bHERMES_HOME\b"), "OPENCLAW_STATE_DIR"),
    (re.compile(r"~/\.hermes/skills/"), "~/.openclaw/skills/"),
    (re.compile(r"~/\.hermes/skills\b"), "~/.openclaw/skills"),
)


def rewrite_body_for_openclaw(body: str) -> str:
    body = _SUPPORT_PATH_RE.sub(lambda m: "{baseDir}/" + m.group(1), body)
    for pattern, replacement in _BODY_REPLACEMENTS:
        body = pattern.sub(replacement, body)
    return body


def build_openclaw_meta(fm: dict[str, Any], category: str) -> dict[str, Any]:
    meta: dict[str, Any] = {}
    if category in CATEGORY_EMOJI:
        meta["emoji"] = CATEGORY_EMOJI[category]

    mapped = sorted({OS_MAP[str(p).lower().strip()] for p in as_list(fm.get("platforms"))
                     if str(p).lower().strip() in OS_MAP})
    if mapped and set(mapped) != ALL_OS:
        meta["os"] = mapped

    requires: dict[str, Any] = {}
    raw_prereq = fm.get("prerequisites")
    prereq: dict[str, Any] = raw_prereq if isinstance(raw_prereq, dict) else {}
    bins = sorted({str(c).strip() for c in as_list(prereq.get("commands"))
                   if _BIN_NAME_RE.match(str(c).strip())})
    if bins:
        requires["bins"] = bins

    env_vars: list[str] = [str(v) for v in as_list(prereq.get("env"))]
    for item in as_list(fm.get("required_environment_variables")):
        if isinstance(item, dict) and item.get("name"):
            env_vars.append(str(item["name"]))
        elif isinstance(item, str):
            env_vars.append(item)
    envs = sorted({e.strip() for e in env_vars if _ENV_NAME_RE.match(e.strip())})
    if envs:
        requires["env"] = envs
        keyish = [e for e in envs if _API_KEY_RE.search(e)]
        if len(envs) == 1:
            meta["primaryEnv"] = envs[0]
        elif len(keyish) == 1:
            meta["primaryEnv"] = keyish[0]
    if requires:
        meta["requires"] = requires

    # Idempotence: a skill that already carries metadata.openclaw keeps it (explicit values win).
    md = fm.get("metadata")
    existing = md.get("openclaw") if isinstance(md, dict) else None
    if isinstance(existing, dict):
        merged = dict(meta)
        merged.update(existing)
        meta = merged
    return meta


def render_skill_md(name: str, desc: str, homepage: str, meta: dict[str, Any], body: str) -> str:
    lines = ["---", "name: %s" % name, "description: %s" % json.dumps(desc, ensure_ascii=False)]
    if homepage:
        lines.append("homepage: %s" % homepage)
    if meta:
        # OpenClaw reads metadata as a single-line JSON object inside the YAML frontmatter.
        lines.append("metadata: %s" % json.dumps({"openclaw": meta}, ensure_ascii=False, sort_keys=True))
    lines.append("---")
    return "\n".join(lines) + "\n\n" + body.lstrip("\r\n")


# --------------------------------------------------------------------------------------------------------
# Filesystem: never follow links, never leave the roots
# --------------------------------------------------------------------------------------------------------
def linked_stat(st: os.stat_result) -> bool:
    return stat.S_ISLNK(st.st_mode) or bool(getattr(st, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0))


def is_link(path: Path) -> bool:
    try:
        return linked_stat(path.lstat())
    except FileNotFoundError:
        return False


def checked_path(path: Path) -> Path:
    """Check the original spelling, including missing leaves below an existing link."""
    path = Path(path)
    if ".." in path.parts:
        raise SkillError("parent traversal in path: %s" % path)
    path = path.absolute()
    for part in (*reversed(path.parents), path):
        if is_link(part):
            raise SkillError("link or reparse point in path: %s" % part)
    return path


def require_public_path(path: Path) -> None:
    if FORBIDDEN_SOURCE_PARTS.intersection(part.casefold() for part in path.parts):
        raise SkillError("refusing to read a private skills directory: %s" % path)


def validate_source_tree(root: Path) -> Path:
    root = checked_path(root)
    require_public_path(root)
    if not root.is_dir():
        raise SkillError("source directory not found: %s" % root)
    root = root.resolve(strict=True)
    require_public_path(root)  # also check expanded Windows short names
    pending = [root]
    while pending:
        for entry in checked_path(pending.pop()).iterdir():
            st = entry.lstat()
            if linked_stat(st):
                raise SkillError("link in skills source: %s" % entry)
            if stat.S_ISDIR(st.st_mode):
                if entry.name.casefold() not in FORBIDDEN_SOURCE_PARTS and entry.name not in EXCLUDED_DIRS:
                    pending.append(entry)
            elif not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
                raise SkillError("expected a singly linked regular source file: %s" % entry)
    return root


@contextmanager
def parent_directory(path: Path):
    """Pin each POSIX directory without following links. Windows rechecks the named path."""
    if os.open not in os.supports_dir_fd or not hasattr(os, "O_NOFOLLOW"):
        yield None
        return
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(path.anchor, flags)
    try:
        for part in path.parent.parts[1:]:
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


@contextmanager
def open_source(path: Path):
    """Recheck the opened inode before reading any SKILL.md or support bytes."""
    path = checked_path(path)
    require_public_path(path)
    before = path.lstat()
    if linked_stat(before) or not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
        raise SkillError("unsafe source file: %s" % path)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    with parent_directory(path) as parent:
        fd = os.open(path, flags) if parent is None else os.open(path.name, flags, dir_fd=parent)
        with os.fdopen(fd, "rb") as fh:
            st = os.fstat(fh.fileno())
            if not os.path.samestat(st, before) or st.st_nlink != 1 or not os.path.samestat(checked_path(path).lstat(), st):
                raise SkillError("source file changed or has multiple links: %s" % path)
            yield fh


def inside(path: Path, root: Path) -> bool:
    try:
        path.resolve().relative_to(root.resolve())
        return True
    except (ValueError, OSError):
        return False


def has_link_component(path: Path, root: Path) -> bool:
    """True when any component between ``root`` (exclusive) and ``path`` (inclusive) is a link."""
    try:
        rel = path.relative_to(root)
    except ValueError:
        return True
    cur = root
    for part in rel.parts:
        cur = cur.joinpath(part)
        if is_link(cur):
            return True
    return False


def remove_checked_tree(path: Path) -> None:
    path = checked_path(path)
    with parent_directory(path) as parent:
        if parent is not None and sys.version_info >= (3, 11) and shutil.rmtree.avoids_symlink_attacks:
            shutil.rmtree(path.name, dir_fd=parent)
        else:
            shutil.rmtree(checked_path(path))


def remove_dir_inside(victim: Path, root: Path) -> None:
    """Remove the directory ``victim`` only when it lies STRICTLY inside ``root`` and is not a link.
    Anything else (the root itself, a path outside it, a link) is refused - nothing is removed."""
    victim = checked_path(victim)
    root = checked_path(root)
    if root not in victim.parents:
        raise SkillError("refusing to remove a path outside the output root: %s" % victim)
    if victim.exists():
        remove_checked_tree(victim)


def remove_output_root(dst: Path) -> None:
    """--clean: remove the whole output root. Refused for links, shallow paths (a drive or filesystem
    root, a top-level directory) and for the user's home directory."""
    dst = checked_path(dst)
    if not dst.exists():
        return
    home = Path.home().resolve()
    real = dst.resolve()
    if len(real.parts) < 3 or real == home or real in home.parents:
        raise SkillError("refusing to --clean a top-level or home directory: %s" % dst)
    remove_checked_tree(dst)


def iter_skill_files(src_root: Path, stats: dict[str, int]) -> list[Path]:
    """Every SKILL.md under ``src_root`` (sorted, deterministic) without descending into links,
    excluded directories, private-skills or support directories."""
    stack = [src_root]
    found: list[Path] = []
    while stack:
        cur = stack.pop()
        try:
            entries = sorted(os.scandir(cur), key=lambda e: e.name)
        except OSError:
            continue
        skill_here = None
        subdirs = []
        for e in entries:
            p = Path(e.path)
            if is_link(p):
                raise SkillError("link in skills source: %s" % p)
            if e.is_file(follow_symlinks=False) and e.name == "SKILL.md":
                skill_here = p
            elif e.is_dir(follow_symlinks=False):
                if e.name.lower() in FORBIDDEN_SOURCE_PARTS:
                    stats["private_dirs_skipped"] += 1
                    continue
                if e.name in EXCLUDED_DIRS:
                    continue
                subdirs.append(p)
        if skill_here is not None:
            found.append(skill_here)
            continue            # a skill directory ends the descent (same rule as OpenClaw's scanner)
        for d in subdirs:
            if d.name in SUPPORT_DIRS:
                continue
            stack.append(d)
    return sorted(found, key=lambda p: p.as_posix())


def _has_shebang(path: Path) -> bool:
    try:
        with open(path, "rb") as fh:
            return fh.read(2) == b"#!"
    except OSError:
        return False


def copy_support_tree(src_dir: Path, dst_dir: Path, src_root: Path, dst_root: Path) -> int:
    """Copy a support directory verbatim. Links are refused, regular files keep their bytes;
    scripts get the executable bit even when the source filesystem (Windows) cannot carry it."""
    copied = 0
    for cur, dirnames, filenames in os.walk(src_dir, followlinks=False):
        cur_path = Path(cur)
        kept = []
        for d in sorted(dirnames):
            child = cur_path.joinpath(d)
            if is_link(child):
                raise SkillError("link in support directory: %s" % child)
            if d in EXCLUDED_DIRS or d.lower() in FORBIDDEN_SOURCE_PARTS:
                continue
            kept.append(d)
        dirnames[:] = kept
        target_dir = dst_dir.joinpath(cur_path.relative_to(src_dir))
        if not inside(target_dir, dst_root):
            raise SkillError("destination escapes --dst: %s" % target_dir)
        target_dir.mkdir(parents=True, exist_ok=True)
        for f in sorted(filenames):
            sp = cur_path.joinpath(f)
            if is_link(sp):
                raise SkillError("linked support file: %s" % sp)
            if not sp.is_file() or not inside(sp, src_root):
                continue
            dp = target_dir.joinpath(f)
            with open_source(sp) as source, open(checked_path(dp), "xb") as target:
                mode = stat.S_IMODE(os.fstat(source.fileno()).st_mode)
                first = source.read(2)
                target.write(first)
                shutil.copyfileobj(source, target)
            want_exec = bool(mode & 0o111) or f.lower().endswith(EXECUTABLE_SUFFIXES) or first == b"#!"
            try:
                os.chmod(dp, 0o755 if want_exec else 0o644)
            except OSError:
                pass
            copied += 1
    return copied


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def tree_manifest(root: Path) -> list[dict[str, Any]]:
    """Sorted list of every regular file under ``root``: path (posix), bytes, sha256, executable.
    ``executable`` is derived from the file itself (mode bit, script suffix or shebang), so a packer running
    on Windows can still restore +x inside archives."""
    out: list[dict[str, Any]] = []
    if not checked_path(root).is_dir():
        return out
    for cur, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames[:] = sorted(d for d in dirnames if not is_link(Path(cur).joinpath(d)))
        for f in sorted(filenames):
            p = Path(cur).joinpath(f)
            if is_link(p) or not p.is_file():
                continue
            st = os.lstat(p)
            if st.st_nlink != 1:
                raise SkillError("multiple links in skills output: %s" % p)
            under_scripts = "scripts" in p.relative_to(root).parts[:-1]
            out.append({
                "path": p.relative_to(root).as_posix(),
                "bytes": st.st_size,
                "sha256": sha256_file(p),
                "executable": bool(stat.S_IMODE(st.st_mode) & 0o111 and os.name == "posix")
                              or f.lower().endswith(EXECUTABLE_SUFFIXES) or (under_scripts and _has_shebang(p)),
            })
    out.sort(key=lambda e: e["path"])
    return out


# --------------------------------------------------------------------------------------------------------
# Conversion
# --------------------------------------------------------------------------------------------------------
def convert_skill(skill_md: Path, src_root: Path, dst_root: Path, *, skip_bundled: bool,
                  dry_run: bool, flat: bool, seen: dict[str, str]) -> dict[str, Any]:
    rel_dir = skill_md.parent.relative_to(src_root)
    parts = rel_dir.parts
    # The category is the skill's own parent directory: skills/<category>/<name> and
    # skills/optional-curated/<category>/<name> both land in <category>.
    category = (slugify(parts[-2]) if len(parts) >= 2 else "") or "general"
    src_label = rel_dir.as_posix() or "."

    if has_link_component(skill_md, src_root) or not inside(skill_md, src_root):
        raise SkillError("unsafe path to SKILL.md: %s" % skill_md)
    try:
        with open_source(skill_md) as source:
            text = source.read().decode("utf-8", errors="replace").replace("\r\n", "\n").replace("\r", "\n")
    except OSError as exc:
        raise SkillError("cannot read SKILL.md: %s" % exc) from None
    if len(text) > MAX_SKILL_CHARS:
        return {"status": "skipped", "reason": "skill-too-large", "src": src_label, "chars": len(text)}

    fm, body = parse_frontmatter(text)
    if not fm:
        return {"status": "skipped", "reason": "no-frontmatter", "src": src_label}

    name = slugify(fm.get("name") or skill_md.parent.name)
    if not name:
        return {"status": "skipped", "reason": "empty-name", "src": src_label}
    if name in HERMES_ONLY_DENYLIST:
        return {"status": "skipped", "reason": "hermes-only", "name": name, "src": src_label}
    if skip_bundled and name in OPENCLAW_BUNDLED_COLLISIONS:
        return {"status": "skipped", "reason": "openclaw-bundled-exists", "name": name, "src": src_label}

    envs = {str(e).lower().strip() for e in as_list(fm.get("environments")) if str(e).strip()}
    if envs and envs.issubset(HERMES_INTERNAL_ENVIRONMENTS):
        return {"status": "skipped", "reason": "env-gated:" + ",".join(sorted(envs)), "name": name, "src": src_label}

    desc = clean_description(fm.get("description"), name)
    meta = build_openclaw_meta(fm, category)
    homepage = ""
    for key in ("homepage", "repository"):
        candidate = fm.get(key)
        if isinstance(candidate, str) and re.match(r"^https?://[^\s\"'<>]+$", candidate.strip()):
            homepage = candidate.strip()
            break
    new_md = render_skill_md(name, desc, homepage, meta, rewrite_body_for_openclaw(body))

    target_dir = dst_root.joinpath(name) if flat else dst_root.joinpath(category, name)
    checked_path(target_dir)
    if len(target_dir.relative_to(dst_root).parts) > MAX_DEPTH or not inside(target_dir, dst_root):
        raise SkillError("destination path is not acceptable: %s" % target_dir)

    result: dict[str, Any] = {
        "status": "converted", "name": name, "category": category, "src": src_label,
        "dst": target_dir.relative_to(dst_root).as_posix(),
        "os": meta.get("os", []), "requires": meta.get("requires", {}),
        "support_files": 0, "skipped_links": 0,
    }
    if name in seen:
        return {"status": "skipped", "reason": "duplicate-name", "name": name, "src": src_label, "kept": seen[name]}
    if dry_run:
        return result

    dst_root.mkdir(parents=True, exist_ok=True)
    remove_dir_inside(target_dir, dst_root)      # stale files of a previous run do not survive
    target_dir.mkdir(parents=True, exist_ok=True)
    with open(target_dir.joinpath("SKILL.md"), "x", encoding="utf-8", newline="\n") as fh:
        fh.write(new_md)
    for sub in SUPPORT_DIRS:
        src_sub = skill_md.parent.joinpath(sub)
        if is_link(src_sub):
            raise SkillError("linked support directory: %s" % src_sub)
        if src_sub.is_dir():
            result["support_files"] += copy_support_tree(src_sub, target_dir.joinpath(sub), src_root, dst_root)
    return result


def convert_tree(src: Path | list[Path], dst: Path, *, skip_bundled: bool = True, dry_run: bool = False,
                 flat: bool = False, clean: bool = False) -> dict[str, Any]:
    try:
        roots = [validate_source_tree(root) for root in (src if isinstance(src, list) else [src])]
        dst = checked_path(dst)
        if any(inside(dst, root) or inside(root, dst) for root in roots):
            raise SkillError("--src and --dst must not contain each other")
        if clean and not dry_run:
            remove_output_root(dst)
    except (OSError, SkillError) as exc:
        raise SystemExit(str(exc)) from exc

    stats = {"links_skipped": 0, "private_dirs_skipped": 0}
    report: dict[str, Any] = {"converted": [], "skipped": [], "errors": []}
    seen: dict[str, str] = {}
    candidates = ((root, skill) for root in roots for skill in iter_skill_files(root, stats))
    for root, skill_md in candidates:
        rel = skill_md.parent.relative_to(root).as_posix() or "."
        try:
            res = convert_skill(skill_md, root, dst, skip_bundled=skip_bundled, dry_run=dry_run, flat=flat, seen=seen)
        except SkillError as exc:
            report["errors"].append({"src": rel, "error": str(exc)})
            continue
        except Exception as exc:  # unexpected: still reported, the run goes on
            report["errors"].append({"src": rel, "error": "%s: %s" % (type(exc).__name__, exc)})
            continue
        if res["status"] != "converted":
            report["skipped"].append(res)
            continue
        seen[res["name"]] = res["dst"]
        report["converted"].append(res)

    return {
        "converter": "convert-hermes-to-openclaw-skills",
        "converter_version": CONVERTER_VERSION,
        "hermes_source": HERMES_SOURCE,
        "openclaw_target": OPENCLAW_TARGET,
        "yaml_backend": "pyyaml" if _have_pyyaml() else "builtin",
        "src": str(roots[0]) if len(roots) == 1 else [str(root) for root in roots],
        "dst": str(dst),
        "dry_run": dry_run,
        "layout": "flat" if flat else "grouped",
        "converted_count": len(report["converted"]),
        "skipped_count": len(report["skipped"]),
        "error_count": len(report["errors"]),
        "links_skipped": stats["links_skipped"],
        "private_dirs_skipped": stats["private_dirs_skipped"],
        "converted": report["converted"],
        "skipped": report["skipped"],
        "errors": report["errors"],
    }


# --------------------------------------------------------------------------------------------------------
# Self-test: synthetic Hermes skills in a temp directory, every mapping rule asserted
# --------------------------------------------------------------------------------------------------------
def _write(path: Path, text: str, mode: int | None = None) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)
    if mode is not None:
        try:
            os.chmod(path, mode)
        except OSError:
            pass


_SELFTEST_ARXIV = """---
name: ArXiv Digest
description: >
  Summarize new arXiv papers: fetch, rank and digest the most relevant
  preprints for a topic, then write a short annotated reading list with links and a one-line takeaway for every paper found.
version: 1.2.0
author: "Synthetic, Hermes Agent"
license: MIT
platforms: [macos, linux]
prerequisites:
  commands: [curl, jq, curl]
  env: [ARXIV_API_KEY]
homepage: https://example.com/arxiv-digest
metadata:
  hermes:
    tags: [Research, Papers]
    related_skills: [llm-wiki]
---

# ArXiv Digest

Run `scripts/fetch.sh` first, then read references/ranking.md and ./templates/digest.md.
Already converted paths stay: {baseDir}/scripts/fetch.sh and src/scripts/build.py and https://example.com/scripts/x.js.
Use `skill_view("arxiv-digest", file_path="references/ranking.md")` for details.
State lives in $HERMES_HOME/skills and in ~/.hermes/skills/research; HERMES_HOME may be overridden.
"""

_SELFTEST_MEETING = """---
name: meeting-notes
description: "Turn a transcript into decisions: owners, deadlines."
platforms:
  - macos
  - linux
  - windows
prerequisites:
  commands:
    - ffmpeg
required_environment_variables:
  - name: OPENAI_API_KEY
    description: transcription
  - name: NOTES_DIR
---
Body with assets/template.docx reference.
"""


def self_test() -> int:
    failures: list[str] = []
    checks = 0

    def check(cond: bool, label: str) -> None:
        nonlocal checks
        checks += 1
        if not cond:
            failures.append(label)

    links_made = False
    with tempfile.TemporaryDirectory(prefix="hm-oc-skills-selftest-") as tmp:
        base = Path(tmp).resolve()
        src = base.joinpath("hermes-skills")
        dst = base.joinpath("openclaw-skills")
        arxiv = src.joinpath("research", "arxiv-digest")

        # 1. Full-featured skill: platforms, prerequisites, env, tags, body rewrites, support dirs, BOM.
        _write(arxiv.joinpath("SKILL.md"), "﻿" + _SELFTEST_ARXIV)
        _write(arxiv.joinpath("scripts", "fetch.sh"), "#!/bin/sh\necho fetch\n", 0o755)
        _write(arxiv.joinpath("scripts", "lib", "rank.py"), "print('rank')\n", 0o644)
        _write(arxiv.joinpath("references", "ranking.md"), "# Ranking\n", 0o644)
        _write(arxiv.joinpath("templates", "digest.md"), "# Digest\n", 0o644)
        _write(arxiv.joinpath("assets", "logo.txt"), "logo\n", 0o644)
        # A nested SKILL.md inside a support dir is reference material, never a skill of its own.
        _write(arxiv.joinpath("references", "nested", "SKILL.md"),
               "---\nname: nested-ghost\ndescription: must not be converted\n---\nbody\n")
        # 2. All three platforms -> no os filter; block-style lists; required_environment_variables.
        _write(src.joinpath("productivity", "meeting-notes", "SKILL.md"), _SELFTEST_MEETING)
        # 3. Windows-only skill without a category directory -> category "general".
        _write(src.joinpath("win-clipboard", "SKILL.md"),
               "---\nname: win-clipboard\ndescription: Read and write the Windows clipboard\nplatforms: windows\n---\n"
               "Use scripts/clip.ps1.\n")
        _write(src.joinpath("win-clipboard", "scripts", "clip.ps1"), "Get-Clipboard\n")
        # 4-7. Skips: Hermes-only, bundled collision, env-gated, archive dir.
        _write(src.joinpath("software-development", "hermes-agent", "SKILL.md"),
               "---\nname: hermes-agent\ndescription: Hermes internals\n---\nx\n")
        _write(src.joinpath("note-taking", "obsidian", "SKILL.md"),
               "---\nname: obsidian\ndescription: Obsidian vault helper\n---\nx\n")
        _write(src.joinpath("devops", "kanban-worker", "SKILL.md"),
               "---\nname: kanban-worker\ndescription: Kanban only\nenvironments: [kanban, s6]\n---\nx\n")
        _write(src.joinpath(".archive", "old-skill", "SKILL.md"),
               "---\nname: old-skill\ndescription: archived\n---\nx\n")
        # 8. Private skills are never read, even when they sit inside --src.
        _write(src.joinpath("private-skills", "owner-secret", "SKILL.md"),
               "---\nname: owner-secret\ndescription: PRIVATE-MARKER-DO-NOT-SHIP\n---\nPRIVATE-MARKER-DO-NOT-SHIP\n")
        # 9. Duplicate name in another category -> first (sorted) wins.
        _write(src.joinpath("web", "meeting-notes", "SKILL.md"),
               "---\nname: meeting-notes\ndescription: duplicate\n---\ndup\n")
        # 10. No frontmatter -> skipped, not an error.
        _write(src.joinpath("creative", "no-frontmatter", "SKILL.md"), "# Just a readme\n")
        # 11. Docker + kanban environments -> kept (not Hermes-internal only); nested optional category.
        _write(src.joinpath("optional-curated", "devops", "docker-helper", "SKILL.md"),
               "---\nname: docker-helper\ndescription: Manage containers\nenvironments: [docker, kanban]\n"
               "prerequisites:\n  commands: docker\n  env: [DOCKER_HOST, REGISTRY_TOKEN]\n---\nSee references/cheatsheet.md.\n")
        # 12. Links inside a support dir are never followed or copied.
        outside = base.joinpath("outside-secret")
        _write(outside.joinpath("secret.txt"), "LINK-TARGET-MARKER\n")
        try:
            os.symlink(outside, arxiv.joinpath("assets", "linked"), target_is_directory=True)
            os.symlink(outside.joinpath("secret.txt"), arxiv.joinpath("scripts", "linked.txt"))
            links_made = True
        except (OSError, NotImplementedError):
            links_made = False  # no symlink privilege (Windows without developer mode): link checks skipped

        def refuses(source: Path, destination: Path, label: str) -> None:
            try:
                convert_tree(source, destination, clean=True)
            except SystemExit:
                check(True, label)
            else:
                check(False, label)

        if links_made:
            refuses(src, dst, "linked source refused before conversion")
        for link in (arxiv / "assets/linked", arxiv / "scripts/linked.txt"):
            if link.is_symlink():
                link.unlink()
        hardlink = arxiv / "assets/hardlink"
        os.link(outside / "secret.txt", hardlink)
        refuses(src, dst, "multiply linked support file refused before conversion")
        hardlink.unlink()
        alias_md = src / "hardlinked-skill" / "SKILL.md"
        alias_md.parent.mkdir()
        os.link(arxiv / "SKILL.md", alias_md)
        refuses(src, dst, "multiply linked SKILL.md refused")
        alias_md.unlink()
        alias_md.parent.rmdir()
        if links_made:
            alias = base / "output-alias"
            alias.symlink_to(outside, target_is_directory=True)
            (outside / "child").mkdir()
            (outside / "child/keep").write_bytes(b"keep")
            refuses(src, alias, "--clean refuses a linked output root")
            refuses(src, alias / "child", "--clean refuses a linked output ancestor")
            check((outside / "child/keep").read_bytes() == b"keep", "linked ancestor cleanup preserves subtree")
            check((outside / "secret.txt").read_text().strip() == "LINK-TARGET-MARKER", "unrelated directory preserved")
            alias.unlink()

        report = convert_tree(src, dst)
        conv = {c["name"]: c for c in report["converted"]}
        skips = {(s.get("name") or s.get("src")): s.get("reason") for s in report["skipped"]}

        check(report["error_count"] == 0, "no errors: %r" % report["errors"])
        check(sorted(conv) == ["arxiv-digest", "docker-helper", "meeting-notes", "win-clipboard"],
              "converted set: %r" % sorted(conv))
        check(skips.get("hermes-agent") == "hermes-only", "hermes-only denylist skip")
        check(skips.get("obsidian") == "openclaw-bundled-exists", "bundled collision skip")
        check(skips.get("kanban-worker") == "env-gated:kanban,s6", "env-gated skip: %r" % skips.get("kanban-worker"))
        check(skips.get("creative/no-frontmatter") == "no-frontmatter", "no-frontmatter skip")
        check(any(s.get("reason") == "duplicate-name" for s in report["skipped"]), "duplicate-name skip")
        check("old-skill" not in conv and "nested-ghost" not in conv and "owner-secret" not in conv,
              "archive / nested / private skills are not converted")
        check(report["private_dirs_skipped"] == 1, "private-skills directory skipped and counted")

        out_arxiv = dst.joinpath("research", "arxiv-digest")
        arxiv_md = out_arxiv.joinpath("SKILL.md")
        check(arxiv_md.is_file(), "grouped layout <category>/<name>/SKILL.md")
        text = arxiv_md.read_text(encoding="utf-8") if arxiv_md.is_file() else ""
        fm, body = parse_frontmatter(text)
        check(text.startswith("---\nname: arxiv-digest\n"), "BOM stripped, name slugified first")
        desc = fm.get("description") or ""
        check(isinstance(desc, str) and 0 < len(desc) <= MAX_DESCRIPTION and "\n" not in desc and desc.endswith("..."),
              "description is one line <= 160 chars with ellipsis: %r" % desc)
        check(fm.get("homepage") == "https://example.com/arxiv-digest", "homepage passed through")
        check(sorted(fm) == ["description", "homepage", "metadata", "name"],
              "only OpenClaw frontmatter keys remain: %r" % sorted(fm))
        meta_line = next((ln for ln in text.splitlines() if ln.startswith("metadata: ")), "")
        meta = json.loads(meta_line[len("metadata: "):]) if meta_line else {}
        oc = meta.get("openclaw", {})
        check(set(meta) == {"openclaw"}, "metadata holds only openclaw (hermes tags dropped)")
        check(oc.get("os") == ["darwin", "linux"], "platforms -> os: %r" % oc.get("os"))
        check(oc.get("requires", {}).get("bins") == ["curl", "jq"], "commands -> requires.bins (dedup, sorted)")
        check(oc.get("requires", {}).get("env") == ["ARXIV_API_KEY"], "env -> requires.env")
        check(oc.get("primaryEnv") == "ARXIV_API_KEY", "single env -> primaryEnv")
        check(oc.get("emoji") == CATEGORY_EMOJI["research"], "category emoji")
        check("`{baseDir}/scripts/fetch.sh`" in body, "scripts/ -> {baseDir}/scripts/")
        check("{baseDir}/references/ranking.md and {baseDir}/templates/digest.md." in body,
              "references/ and ./templates/ -> {baseDir}/...")
        check("{baseDir}/{baseDir}" not in body and "{baseDir}/scripts/fetch.sh and src/scripts/build.py" in body,
              "already-converted and nested project paths untouched")
        check("https://example.com/scripts/x.js" in body, "URL path untouched")
        check("skill_view(" not in body and "read the referenced file under `{baseDir}/`" in body,
              "skill_view hint rewritten")
        check("HERMES_HOME" not in body and "OPENCLAW_STATE_DIR may be overridden" in body,
              "HERMES_HOME -> OPENCLAW_STATE_DIR")
        check("~/.hermes/skills" not in body and "~/.openclaw/skills/research" in body
              and "in ~/.openclaw/skills and" in body, "~/.hermes/skills -> ~/.openclaw/skills")

        check(all(out_arxiv.joinpath(*p).is_file() for p in (("scripts", "fetch.sh"), ("scripts", "lib", "rank.py"),
              ("references", "ranking.md"), ("templates", "digest.md"), ("assets", "logo.txt"))),
              "support dirs copied verbatim")
        check(out_arxiv.joinpath("scripts", "fetch.sh").read_bytes() == b"#!/bin/sh\necho fetch\n",
              "support file bytes identical")
        if os.name == "posix":
            check(bool(os.stat(out_arxiv.joinpath("scripts", "fetch.sh")).st_mode & 0o111), "+x preserved on fetch.sh")
            check(bool(os.stat(out_arxiv.joinpath("scripts", "lib", "rank.py")).st_mode & 0o111), "+x set on .py script")
            check(not os.stat(out_arxiv.joinpath("references", "ranking.md")).st_mode & 0o111, "docs are not executable")
        manifest = {e["path"]: e for e in tree_manifest(dst)}
        check(manifest.get("research/arxiv-digest/scripts/fetch.sh", {}).get("executable") is True,
              "manifest marks scripts executable (for zip packers on Windows)")
        check(manifest.get("research/arxiv-digest/references/ranking.md", {}).get("executable") is False,
              "manifest marks docs non-executable")

        mtext = _read(dst.joinpath("productivity", "meeting-notes", "SKILL.md"))
        mline = next((ln for ln in mtext.splitlines() if ln.startswith("metadata: ")), "")
        moc = json.loads(mline[len("metadata: "):]).get("openclaw", {}) if mline else {}
        check("os" not in moc, "all three platforms -> no os filter")
        check(moc.get("requires", {}).get("bins") == ["ffmpeg"], "block-list commands")
        check(moc.get("requires", {}).get("env") == ["NOTES_DIR", "OPENAI_API_KEY"],
              "required_environment_variables -> env")
        check(moc.get("primaryEnv") == "OPENAI_API_KEY", "one key-like env among several -> primaryEnv")
        check('description: "Turn a transcript into decisions: owners, deadlines."' in mtext,
              "description JSON-quoted (colon safe)")
        check("{baseDir}/assets/template.docx" in mtext, "assets/ -> {baseDir}/assets/")
        check("dup" not in mtext, "duplicate did not overwrite the first skill")
        check(not dst.joinpath("web", "meeting-notes").exists(), "duplicate output directory removed")

        wtext = _read(dst.joinpath("general", "win-clipboard", "SKILL.md"))
        check('"os": ["win32"]' in wtext and "{baseDir}/scripts/clip.ps1" in wtext,
              "scalar platforms: windows -> os [win32], category general")
        dtext = _read(dst.joinpath("devops", "docker-helper", "SKILL.md"))
        check('"bins": ["docker"]' in dtext and '"env": ["DOCKER_HOST", "REGISTRY_TOKEN"]' in dtext
              and '"primaryEnv": "REGISTRY_TOKEN"' in dtext,
              "nested optional category -> devops; scalar command + two env vars (one key-like)")

        everything = "\n".join(_read(p) for p in sorted(dst.rglob("*")) if p.is_file())
        check("PRIVATE-MARKER-DO-NOT-SHIP" not in everything, "private skill content never reaches the output")
        if links_made:
            check("LINK-TARGET-MARKER" not in everything, "link targets are never copied")
            check(not out_arxiv.joinpath("assets", "linked").exists()
                  and not out_arxiv.joinpath("scripts", "linked.txt").exists(), "links inside support dirs are skipped")

        # Determinism + idempotence: a second run gives byte-identical output, and converting the OUTPUT
        # again changes nothing.
        first = {e["path"]: e["sha256"] for e in tree_manifest(dst)}
        convert_tree(src, dst, clean=True)
        second = {e["path"]: e["sha256"] for e in tree_manifest(dst)}
        check(first == second and len(first) > 0, "deterministic output across runs")
        dst2 = base.joinpath("openclaw-skills-2")
        rep2 = convert_tree(dst, dst2)
        third = {e["path"]: e["sha256"] for e in tree_manifest(dst2)}
        check(rep2["error_count"] == 0 and first == third, "idempotent: converting the output changes nothing")

        # --override-bundled converts the collision; --flat layout; dry-run writes nothing.
        dst3 = base.joinpath("openclaw-skills-3")
        rep3 = convert_tree(src, dst3, skip_bundled=False, flat=True)
        check("obsidian" in {c["name"] for c in rep3["converted"]} and dst3.joinpath("obsidian", "SKILL.md").is_file(),
              "--override-bundled + --flat")
        dst4 = base.joinpath("openclaw-skills-4")
        rep4 = convert_tree(src, dst4, dry_run=True)
        check(rep4["converted_count"] == 4 and not dst4.exists(), "dry-run reports but writes nothing")

        # Refusals: a private-skills source, nested src/dst, removal outside the output root.
        for bad_src, bad_dst, label in ((src.joinpath("private-skills"), base.joinpath("x1"), "private-skills source refused"),
                                        (src, src.joinpath("out"), "dst inside src refused")):
            try:
                convert_tree(bad_src, bad_dst)
                check(False, label)
            except SystemExit:
                check(True, label)
        for victim, label in ((dst, "remove_dir_inside refuses the root itself"),
                              (outside, "remove_dir_inside refuses a path outside the root")):
            try:
                remove_dir_inside(victim, dst)
                check(False, label)
            except SkillError:
                check(victim.exists(), label)

    result = {"self_test": "passed" if not failures else "FAILED", "checks": checks, "failures": failures,
              "symlink_checks": "ran" if links_made else "skipped (no symlink privilege)",
              "yaml_backend": "pyyaml" if _have_pyyaml() else "builtin"}
    print(json.dumps(result, indent=2, ensure_ascii=False))
    return 0 if not failures else 1


def _read(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Convert Hermes skills (SKILL.md tree) into OpenClaw-native skills.")
    ap.add_argument("--src", type=Path, help="Hermes skills root (e.g. hermes-agent/skills)")
    ap.add_argument("--dst", type=Path, help="output root (becomes ~/.openclaw/skills content)")
    ap.add_argument("--skip-bundled", dest="skip_bundled", action="store_true", default=True,
                    help="skip names OpenClaw already bundles (default)")
    ap.add_argument("--override-bundled", dest="skip_bundled", action="store_false",
                    help="convert skills even when OpenClaw bundles a skill with the same name")
    ap.add_argument("--flat", action="store_true", help="write <dst>/<name> instead of <dst>/<category>/<name>")
    ap.add_argument("--clean", action="store_true", help="remove --dst before converting")
    ap.add_argument("--dry-run", action="store_true", help="report only, write nothing")
    ap.add_argument("--report", type=Path, help="also write the JSON report to this file")
    ap.add_argument("--self-test", action="store_true", help="run the built-in conversion self-test and exit")
    args = ap.parse_args(argv)

    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8")
        except (OSError, ValueError):
            pass
    if args.self_test:
        return self_test()
    if not args.src or not args.dst:
        ap.print_usage(sys.stderr)
        print("error: --src and --dst are required (or use --self-test)", file=sys.stderr)
        return 2

    summary = convert_tree(args.src, args.dst, skip_bundled=args.skip_bundled, dry_run=args.dry_run,
                           flat=args.flat, clean=args.clean)
    text = json.dumps(summary, indent=2, ensure_ascii=False)
    print(text)
    if args.report and not args.dry_run:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        with open(args.report, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(text + "\n")
    return 1 if summary["error_count"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
