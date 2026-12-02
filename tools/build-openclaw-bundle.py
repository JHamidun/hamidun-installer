#!/usr/bin/env python3
"""Build vendor/openclaw-bundle: an offline npm cache for openclaw@2026.11.12 plus OpenClaw-native skills.

  vendor/openclaw-bundle/
    npm-cache.tar          pre-warmed npm cache (cacache) packed into ONE file; unpacked it is the directory for
                           ``npm install -g openclaw@2026.11.12 --offline --cache <dir>``
    skills/                Hermes skills converted by tools/convert-hermes-to-openclaw-skills.py
    SHA256SUMS             "<sha256>  <path>" for npm-cache.tar and every file under skills/
    bundle-manifest.json   component, version, platforms, root tarball integrity, counts, SHA256SUMS hash

Why one tar and not the cache directory (``--cache-layout dir`` still writes the directory form): cacache names every
content blob by its 124-character sha512 tail, six directories deep. Under a staging or installer path that is already
~100 characters long those names pass the 260-character MAX_PATH of Windows, where the elevated PowerShell installer
would have to read and copy thousands of them; one short-named file has no such limit, is verified with a single
SHA-256, and is unpacked by ``tar`` under the user's own account.

npm cache (the tools/prune-npm-cache.js pattern, adapted):
  * the cache is built into an EMPTY directory every time, so stale versions never accumulate. The
    version-pruner itself is NOT run here: it keeps one version per package, while a dependency tree legitimately
    holds several versions of the same package - pruning would break the offline install;
  * ``--ignore-scripts``: the step fills the cache with tarballs, it does not run third-party install scripts on the
    build machine;
  * one ``npm install`` per target platform with ``--os/--cpu``, so the platform-specific optional packages
    (node-pty, resvg, esbuild, sqlite-vec, fs-safe, ...) of win32-x64, darwin-arm64 and darwin-x64 are all cached,
    whatever machine the build runs on;
  * dangling content blobs (no index entry points at them), logs and npx leftovers are removed afterwards -
    index entries are never removed, so the cache cannot claim content it does not have;
  * the root tarball must be present with the registry integrity pinned below (the install scripts check the same pin);
  * the tar is deterministic: sorted member names, zeroed owner and time, files only (PAX format - the blob names
    are longer than plain ustar allows).

Skills source (first that exists): ``--hermes-skills DIR`` ... | ``vendor/hermes-bundle/skills`` |
a download of NousResearch/hermes-agent@v0.23.5 (bundled ``skills/`` + curated ``optional-skills``). A source path
containing a private skills root or a linked source file is refused before conversion.

Usage:
  python tools/build-openclaw-bundle.py
  python tools/build-openclaw-bundle.py --platforms win32-x64 --out vendor/openclaw-bundle
  python tools/build-openclaw-bundle.py --cache-layout dir    # keep npm-cache/ as a directory instead of the tar
  python tools/build-openclaw-bundle.py --skip-npm            # skills + manifest only (fast)
  python tools/build-openclaw-bundle.py --skip-skills
  python tools/build-openclaw-bundle.py --self-test           # offline transactional publication test
  python tools/build-openclaw-bundle.py --verify-only         # re-check an existing bundle against SHA256SUMS

Exit codes: 0 - bundle complete and verified; 1 - a step failed; 2 - bad arguments.
"""
from __future__ import annotations

import argparse
import base64
import ctypes
import datetime
import hashlib
import importlib.util
from functools import lru_cache
import json
import os
import re
import stat
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unicodedata
import urllib.request
from pathlib import Path

COMPONENT = "openclaw"
VERSION = "2026.11.12"
PACKAGE = "openclaw@" + VERSION
# dist.integrity of openclaw@2026.11.12 on registry.npmjs.org (openclaw-2026.11.12.tgz).
ROOT_INTEGRITY = "sha512-YI/DYLQ3t59tMQoWcePggR0X56QUu7odOQf1wj4uNUURjPqdMuUktnxr+E/JKD3zM9NVlgOZwXNubyzGqv+3Hg=="
HERMES_TAG = "v0.23.5"
HERMES_TARBALL = "https://github.com/NousResearch/hermes-agent/archive/refs/tags/%s.tar.gz" % HERMES_TAG
# Curated upstream optional skills (Tier B): <category>/<name> under optional-skills/.
CURATED_OPTIONAL = (
    "autonomous-ai-agents/opencode", "autonomous-ai-agents/dynamic-workflow",
    "creative/excalidraw", "creative/design-md", "creative/concept-diagrams",
    "creative/social-media-content-calendar", "creative/sketch",
    "devops/docker-management", "devops/watchers",
    "finance/excel-author", "finance/pptx-author", "finance/stocks",
    "mcp/fastmcp", "mcp/mcporter",
    "productivity/live-dashboard", "productivity/decision-questionnaire",
    "research/rss-feeds", "research/scrapling", "research/llm-wiki",
    "software-development/ast-grep", "software-development/grill-me",
    "software-development/hermes-agent-skill-authoring", "software-development/pr-lens",
    "software-development/subagent-driven-development",
    "web-development/publish-site", "web-development/cloudflare-temporary-deploy",
)
PLATFORMS = {"win32-x64": ("win32", "x64"), "darwin-arm64": ("darwin", "arm64"), "darwin-x64": ("darwin", "x64")}
REPO_ROOT = Path(__file__).resolve().parent.parent
TOOLS_DIR = Path(__file__).resolve().parent


def log(msg: str) -> None:
    print("[openclaw-bundle] " + msg, flush=True)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def is_link(path: Path) -> bool:
    try:
        return path.is_symlink() or bool(getattr(os.lstat(path), "st_file_attributes", 0) & 0x400)
    except FileNotFoundError:
        return False


def remove_tree(victim: Path, must_be_inside: Path) -> None:
    """Remove a directory only when it lies strictly inside ``must_be_inside`` and is not a link."""
    victim = Path(victim)
    if not victim.exists():
        return
    real_victim = victim.resolve()
    real_root = Path(must_be_inside).resolve()
    if is_link(victim) or real_victim == real_root or real_root not in real_victim.parents:
        raise RuntimeError("refusing to remove %s (not strictly inside %s)" % (victim, must_be_inside))
    shutil.rmtree(str(real_victim))


def npm_executable() -> str:
    exe = shutil.which("npm.cmd" if os.name == "nt" else "npm") or shutil.which("npm")
    if not exe:
        raise RuntimeError("npm not found on PATH")
    return exe


def integrity_blob(cache: Path, integrity: str) -> Path:
    algo, b64 = integrity.split("-", 1)
    hexd = base64.b64decode(b64).hex()
    return cache.joinpath("_cacache", "content-v2", algo, hexd[:2], hexd[2:4], hexd[4:])


def check_root_tarball(cache: Path) -> None:
    blob = integrity_blob(cache, ROOT_INTEGRITY)
    if not blob.is_file():
        raise RuntimeError("the cache does not hold %s with the pinned integrity" % PACKAGE)
    h = hashlib.sha512()
    with open(blob, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    if "sha512-" + base64.b64encode(h.digest()).decode("ascii") != ROOT_INTEGRITY:
        raise RuntimeError("root tarball of %s does not match the pinned registry integrity" % PACKAGE)


def referenced_blobs(cache: Path) -> set[str]:
    """Resolved paths of every content blob an index entry points at."""
    keep: set[str] = set()
    index = cache.joinpath("_cacache", "index-v5")
    for cur, _dirs, files in os.walk(index):
        for name in files:
            try:
                text = Path(cur).joinpath(name).read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            for line in text.split("\n"):
                tab = line.find("\t")
                if tab < 0:
                    continue
                try:
                    entry = json.loads(line[tab + 1:])
                except ValueError:
                    continue
                integ = (entry or {}).get("integrity")
                if isinstance(integ, str) and "-" in integ:
                    try:
                        keep.add(str(integrity_blob(cache, integ.split()[0]).resolve()))
                    except Exception:
                        pass
    return keep


def tidy_cache(cache: Path) -> int:
    """Drop logs / npx / tmp and dangling blobs. Index entries are never touched."""
    for junk in ("_logs", "_npx", "_update-notifier-last-checked"):
        p = cache.joinpath(junk)
        if p.is_dir():
            remove_tree(p, cache)
        elif p.is_file():
            p.unlink()
    tmp = cache.joinpath("_cacache", "tmp")
    if tmp.is_dir():
        remove_tree(tmp, cache)
    keep = referenced_blobs(cache)
    removed = 0
    content = cache.joinpath("_cacache", "content-v2")
    for cur, _dirs, files in os.walk(content):
        for name in files:
            blob = Path(cur).joinpath(name)
            if str(blob.resolve()) not in keep:
                blob.unlink()
                removed += 1
    return removed


CACHE_TAR = "npm-cache.tar"


def blob_member_name(integrity: str) -> str:
    """Path of a content blob relative to the cache root (the member name inside npm-cache.tar)."""
    algo, b64 = integrity.split("-", 1)
    hexd = base64.b64decode(b64).hex()
    return "/".join(("_cacache", "content-v2", algo, hexd[:2], hexd[2:4], hexd[4:]))


def pack_cache_tar(cache: Path, tar_path: Path) -> int:
    """Pack the cache into ONE deterministic tar: sorted names, zeroed owner and time, regular files only."""
    entries = []
    for cur, dirs, names in os.walk(cache):
        dirs.sort()
        if any(is_link(Path(cur) / d) for d in dirs):
            raise RuntimeError("linked directory inside the cache: %s" % cur)
        for name in names:
            p = Path(cur).joinpath(name)
            if is_link(p) or not p.is_file() or p.stat().st_nlink != 1:
                raise RuntimeError("unsafe cache file: %s" % p)
            entries.append((p.relative_to(cache).as_posix(), p))
    entries.sort()
    tmp = tar_path.with_name(tar_path.name + ".part")
    with tarfile.open(str(tmp), "w", format=tarfile.PAX_FORMAT) as tar:
        for rel, p in entries:
            info = tarfile.TarInfo(rel)
            info.size = p.stat().st_size
            info.mode = 0o644
            info.mtime = 0
            info.uid = info.gid = 0
            info.uname = info.gname = ""
            with open(p, "rb") as fh:
                tar.addfile(info, fh)
    os.replace(str(tmp), str(tar_path))
    return len(entries)


def check_root_tarball_in_tar(tar_path: Path) -> int:
    """The packed cache holds only regular files with relative names, and among them the root tarball with the
    pinned registry integrity. Returns the member count."""
    want = blob_member_name(ROOT_INTEGRITY)
    count = 0
    found = False
    names = set()
    with tarfile.open(str(tar_path), "r") as tar:
        for member in tar:
            count += 1
            if not member.isfile() or not valid_payload_path(member.name):
                raise RuntimeError("unexpected member in %s: %s" % (tar_path.name, member.name))
            normalized = unicodedata.normalize("NFC", member.name).casefold()
            if normalized in names:
                raise RuntimeError("duplicate cache member: %s" % member.name)
            names.add(normalized)
            if member.name != want:
                continue
            blob = tar.extractfile(member)
            if blob is None:
                raise RuntimeError("cannot read %s from %s" % (want, tar_path.name))
            h = hashlib.sha512()
            while True:
                chunk = blob.read(1 << 20)
                if not chunk:
                    break
                h.update(chunk)
            if "sha512-" + base64.b64encode(h.digest()).decode("ascii") != ROOT_INTEGRITY:
                raise RuntimeError("root tarball of %s inside %s does not match the pinned registry integrity"
                                   % (PACKAGE, tar_path.name))
            found = True
    if not found:
        raise RuntimeError("%s does not hold %s with the pinned integrity" % (tar_path.name, PACKAGE))
    return count


def prewarm_npm_cache(out: Path, platforms: list[str], layout: str = "tar") -> None:
    npm = npm_executable()
    cache = out.joinpath("npm-cache")
    tar_path = out.joinpath(CACHE_TAR)
    cache.mkdir(parents=True)
    with tempfile.TemporaryDirectory(prefix="hm-openclaw-prefix-") as tmp:
        for plat in platforms:
            os_name, cpu = PLATFORMS[plat]
            prefix = Path(tmp).joinpath(plat)
            prefix.mkdir()
            log("npm install %s --ignore-scripts (os=%s cpu=%s) -> cache" % (PACKAGE, os_name, cpu))
            cmd = [npm, "install", PACKAGE, "--prefix", str(prefix), "--cache", str(cache),
                   "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error",
                   "--os=" + os_name, "--cpu=" + cpu]
            rc = subprocess.run(cmd, cwd=str(prefix)).returncode
            if rc != 0:
                raise RuntimeError("npm install failed for %s (exit %d) - the cache is incomplete" % (plat, rc))
        check_root_tarball(cache)
        removed = tidy_cache(cache)
        log("cache tidy: %d dangling blob(s) removed" % removed)
        # Proof, not hope: the same package must install from this cache with the network forbidden.
        for plat in platforms:
            os_name, cpu = PLATFORMS[plat]
            proof = Path(tmp).joinpath("proof-" + plat)
            proof.mkdir()
            cmd = [npm, "install", PACKAGE, "--prefix", str(proof), "--cache", str(cache), "--offline",
                   "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error",
                   "--os=" + os_name, "--cpu=" + cpu]
            rc = subprocess.run(cmd, cwd=str(proof)).returncode
            if rc != 0:
                raise RuntimeError("offline proof install failed for %s (exit %d)" % (plat, rc))
            log("offline proof install ok (%s)" % plat)
        tidy_cache(cache)            # the proof run wrote logs again
    check_root_tarball(cache)
    if layout == "tar":
        count = pack_cache_tar(cache, tar_path)
        check_root_tarball_in_tar(tar_path)
        remove_tree(cache, out)      # the bundle carries the cache once: as the tar
        log("cache packed: %s (%d file(s), %.1f MiB)" % (CACHE_TAR, count, tar_path.stat().st_size / 1048576.0))


@lru_cache(maxsize=1)
def load_converter():
    spec = importlib.util.spec_from_file_location("hm_skill_converter",
                                                  str(TOOLS_DIR.joinpath("convert-hermes-to-openclaw-skills.py")))
    if spec is None or spec.loader is None:
        raise RuntimeError("cannot load tools/convert-hermes-to-openclaw-skills.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def fetch_hermes_skills(work: Path, converter) -> Path:
    """Download hermes-agent@v0.23.5 and unpack bundled skills/ plus the curated optional skills."""
    archive = work.joinpath("hermes-agent.tar.gz")
    log("downloading %s" % HERMES_TARBALL)
    req = urllib.request.Request(HERMES_TARBALL, headers={"User-Agent": "hamidun-setup-bundle-builder"})
    with urllib.request.urlopen(req, timeout=180) as resp, open(archive, "wb") as fh:
        shutil.copyfileobj(resp, fh, 1 << 20)
    dest = work.joinpath("hermes-skills")
    dest.mkdir()
    wanted_optional = {"optional-skills/" + c + "/" for c in CURATED_OPTIONAL}
    count = 0
    with tarfile.open(archive, "r:gz") as tar:
        for member in tar:
            if not member.isfile():
                continue                         # links and special files are never unpacked
            parts = member.name.split("/")
            if len(parts) < 3 or not valid_payload_path(member.name):
                continue
            if any(part.casefold() in converter.FORBIDDEN_SOURCE_PARTS for part in parts):
                continue
            rel = "/".join(parts[1:])            # strip the "hermes-agent-<ver>/" top directory
            if rel.startswith("skills/"):
                target_rel = rel[len("skills/"):]
            elif any(rel.startswith(w) for w in wanted_optional):
                target_rel = "optional-curated/" + rel[len("optional-skills/"):]
            else:
                continue
            target = dest.joinpath(*target_rel.split("/"))
            if dest.resolve() not in target.resolve().parents:
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            src = tar.extractfile(member)
            if src is None:
                continue
            with open(target, "wb") as fh:
                shutil.copyfileobj(src, fh)
            if member.mode & 0o111:
                try:
                    os.chmod(target, 0o755)
                except OSError:
                    pass
            count += 1
    if count == 0:
        raise RuntimeError("no skills found in the hermes-agent archive")
    log("hermes-agent %s: %d skill file(s) unpacked" % (HERMES_TAG, count))
    return dest


def build_skills(out: Path, sources: list[Path], work: Path) -> dict:
    converter = load_converter()
    skills_out = out.joinpath("skills")
    if not sources:
        default = REPO_ROOT.joinpath("vendor", "hermes-bundle", "skills")
        sources = [default] if os.path.lexists(default) else [fetch_hermes_skills(work, converter)]
    # Keep each original path and inode visible to the converter, even with multiple source roots.
    report = converter.convert_tree(sources, skills_out)
    if report["error_count"]:
        raise RuntimeError("skill conversion reported %d error(s): %r" % (report["error_count"], report["errors"][:3]))
    if report["converted_count"] == 0:
        raise RuntimeError("no skills were converted from %s" % sources)
    log("skills: converted %d, skipped %d (source: %s)" % (report["converted_count"], report["skipped_count"],
                                                          ", ".join(str(s) for s in sources)))
    return report


def valid_payload_path(rel: str) -> bool:
    return all(part and not part.endswith((".", " ")) and
               not re.search(r'[\\:<>"|?*\x00-\x1f\x7f]', part) and
               not re.fullmatch(r"(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?", part, re.I)
               for part in rel.split("/"))


def list_payload(out: Path, parts=("npm-cache", CACHE_TAR, "skills")) -> list[dict]:
    files = []
    pending = [out / part for part in parts if os.path.lexists(out / part)]
    while pending:
        p = pending.pop()
        rel = p.relative_to(out).as_posix()
        if rel.startswith("skills/"):
            load_converter().require_public_path(Path(rel))
        st = p.lstat()
        if is_link(p) or not valid_payload_path(rel):
            raise RuntimeError("unsafe bundle path: %s" % p)
        if stat.S_ISDIR(st.st_mode):
            pending.extend(p.iterdir())
        elif stat.S_ISREG(st.st_mode) and st.st_nlink == 1:
            files.append({"path": rel, "bytes": st.st_size, "sha256": sha256_file(p)})
        else:
            raise RuntimeError("expected a singly linked regular file: %s" % p)
    return sorted(files, key=lambda f: f["path"])


def has_npm_cache(out: Path) -> bool:
    return out.joinpath(CACHE_TAR).is_file() or out.joinpath("npm-cache", "_cacache").is_dir()


def write_manifest(out: Path, platforms: list[str], skills_report: dict | None, has_npm: bool) -> None:
    files = list_payload(out)
    sums_text = "".join("%s  %s\n" % (f["sha256"], f["path"]) for f in files)
    with open(out.joinpath("SHA256SUMS"), "w", encoding="utf-8", newline="\n") as fh:
        fh.write(sums_text)
    skill_executables = []
    if skills_report is not None:
        converter = load_converter()
        skill_executables = ["skills/" + e["path"] for e in converter.tree_manifest(out.joinpath("skills")) if e["executable"]]
    tar_entry = next((f for f in files if f["path"] == CACHE_TAR), None)
    dir_files = [f for f in files if f["path"].startswith("npm-cache/")]
    npm_cache: dict = {"present": has_npm, "layout": "tar" if tar_entry else ("dir" if dir_files else "none")}
    if tar_entry:
        npm_cache.update({"file": CACHE_TAR, "bytes": tar_entry["bytes"], "sha256": tar_entry["sha256"],
                          "unpack": "tar -xf npm-cache.tar -C <cache dir>"})
    else:
        npm_cache.update({"files": len(dir_files), "bytes": sum(f["bytes"] for f in dir_files)})
    manifest = {
        "schema": 1, "component": COMPONENT, "version": VERSION, "package": PACKAGE,
        "builtAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "node": ">=24.16.0 <25 || >=26.1.0",
        "platforms": platforms if has_npm else [],
        "rootTarball": {"name": "openclaw-%s.tgz" % VERSION, "integrity": ROOT_INTEGRITY,
                        "cachePath": blob_member_name(ROOT_INTEGRITY)},
        "npmCache": npm_cache,
        "skills": {
            "present": skills_report is not None,
            "source": "NousResearch/hermes-agent@%s" % HERMES_TAG,
            "converter": "tools/convert-hermes-to-openclaw-skills.py",
            "converted": [c["dst"] for c in (skills_report or {}).get("converted", [])],
            "skipped": [{"name": s.get("name") or s.get("src"), "reason": s.get("reason")}
                        for s in (skills_report or {}).get("skipped", [])],
            "files": sum(1 for f in files if f["path"].startswith("skills/")),
            "executables": skill_executables,
        },
        "sha256sums": {"file": "SHA256SUMS", "sha256": hashlib.sha256(sums_text.encode("utf-8")).hexdigest(),
                       "entries": len(files)},
    }
    with open(out.joinpath("bundle-manifest.json"), "w", encoding="utf-8", newline="\n") as fh:
        json.dump(manifest, fh, indent=2, ensure_ascii=False)
        fh.write("\n")


def read_index(out: Path) -> tuple[dict, dict[str, str]]:
    for name in ("bundle-manifest.json", "SHA256SUMS"):
        path = out / name
        if is_link(path) or not path.is_file() or path.stat().st_nlink != 1:
            raise ValueError("missing or linked %s" % path)
    manifest = json.loads((out / "bundle-manifest.json").read_bytes())
    data = (out / "SHA256SUMS").read_bytes()
    index = manifest["sha256sums"]
    if (manifest["component"] != COMPONENT or manifest["version"] != VERSION or index["file"] != "SHA256SUMS"
            or index["sha256"] != hashlib.sha256(data).hexdigest()):
        raise ValueError("bundle-manifest.json does not authenticate this SHA256SUMS")
    listed = {}
    names = set()
    for line in data.decode("utf-8").splitlines():
        digest, rel = line.split("  ", 1)
        normalized = unicodedata.normalize("NFC", rel).casefold()
        if (not re.fullmatch("[0-9a-f]{64}", digest) or not valid_payload_path(rel) or normalized in names
                or not (rel == CACHE_TAR or rel.startswith(("skills/", "npm-cache/")))):
            raise ValueError("invalid or duplicate SHA256SUMS entry: %s" % rel)
        names.add(normalized)
        listed[rel] = digest
    if not listed or index["entries"] != len(listed):
        raise ValueError("SHA256SUMS entry count does not match the manifest")
    return manifest, listed


def verify_bundle(out: Path) -> bool:
    try:
        manifest, listed = read_index(out)
        unexpected = {p.name for p in out.iterdir()} - {"bundle-manifest.json", "SHA256SUMS", "skills", CACHE_TAR, "npm-cache"}
        if unexpected:
            raise ValueError("unexpected files at bundle root: %s" % sorted(unexpected))
        files = list_payload(out)
        actual = {f["path"]: f["sha256"] for f in files}
        missing = listed.keys() - actual.keys()
        extra = actual.keys() - listed.keys()
        changed = [p for p in listed.keys() & actual.keys() if listed[p] != actual[p]]
        log("verify: %d listed, %d changed, %d missing, %d unlisted" % (len(listed), len(changed), len(missing), len(extra)))
        if missing or extra or changed:
            return False
        tar = out / CACHE_TAR
        cache = out / "npm-cache"
        if tar.exists() and cache.exists():
            raise ValueError("both npm cache layouts are present")
        npm = manifest["npmCache"]
        layout = "tar" if tar.exists() else ("dir" if cache.exists() else "none")
        if npm["present"] != has_npm_cache(out) or npm.get("layout", layout) != layout:
            raise ValueError("npm cache layout does not match the manifest")
        if manifest["rootTarball"]["integrity"] != ROOT_INTEGRITY:
            raise ValueError("unexpected root package integrity in the manifest")
        if tar.exists():
            if npm.get("file") != CACHE_TAR or npm.get("sha256") != actual[CACHE_TAR] or npm.get("bytes") != tar.stat().st_size:
                raise ValueError("tar size or digest does not match the manifest")
        else:
            cached = [f for f in files if f["path"].startswith("npm-cache/")]
            if npm["files"] != len(cached) or npm["bytes"] != sum(f["bytes"] for f in cached):
                raise ValueError("directory cache inventory does not match the manifest")
        if tar.exists():
            check_root_tarball_in_tar(tar)
        if cache.exists():
            check_root_tarball(cache)
        if manifest["skills"]["files"] != sum(p.startswith("skills/") for p in listed):
            raise ValueError("skill file count does not match the manifest")
        return True
    except (KeyError, TypeError, ValueError, RuntimeError, OSError, tarfile.TarError, load_converter().SkillError) as exc:
        log("! verification failed: %s" % exc)
        return False


def retain_parts(previous: Path, stage: Path, parts: tuple[str, ...], listed: dict[str, str]) -> None:
    """Verify the copy against the previous index before it can receive a new manifest."""
    expected = {rel: sha for rel, sha in listed.items() if rel.split("/")[0] in parts}
    source_files = list_payload(previous, parts)
    if {f["path"]: f["sha256"] for f in source_files} != expected:
        raise ValueError("retained %s differs from the previous SHA256SUMS" % ", ".join(parts))
    for rel in expected:
        src = previous / rel
        dst = stage / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        if rel.startswith("skills/"):
            with load_converter().open_source(src) as source, dst.open("xb") as target:
                shutil.copyfileobj(source, target)
            dst.chmod(stat.S_IMODE(src.stat().st_mode) & 0o777)
        else:
            shutil.copyfile(src, dst, follow_symlinks=False)
    copied = {f["path"]: f["sha256"] for f in list_payload(stage, parts)}
    if copied != expected:
        raise ValueError("retained %s differs from the previous SHA256SUMS" % ", ".join(parts))


def exchange_directories(stage: Path, out: Path, previous: os.stat_result | None) -> None:
    """Publish the complete generation in one filesystem transaction. No live-name gap on rebuild."""
    load_converter().checked_path(out)
    if previous is None:
        if os.path.lexists(out):
            raise RuntimeError("output appeared during build: %s" % out)
        os.rename(stage, out)
        return
    if not os.path.samestat(out.lstat(), previous):
        raise RuntimeError("output was replaced during build: %s" % out)
    if os.name == "nt":
        # Win32 rename cannot replace a populated directory. NTFS transactions make both renames visible at commit.
        from ctypes import wintypes as w
        ktm = ctypes.WinDLL("ktmw32", use_last_error=True)
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        create = ktm.CreateTransaction
        create.argtypes = [w.LPVOID, w.LPVOID, w.DWORD, w.DWORD, w.DWORD, w.DWORD, w.LPWSTR]
        create.restype = w.HANDLE
        move = kernel.MoveFileTransactedW
        move.argtypes = [w.LPCWSTR, w.LPCWSTR, w.LPVOID, w.LPVOID, w.DWORD, w.HANDLE]
        ktm.CommitTransaction.argtypes = ktm.RollbackTransaction.argtypes = kernel.CloseHandle.argtypes = [w.HANDLE]
        tx = create(None, None, 0, 0, 0, 0, None)
        if tx == w.HANDLE(-1).value:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            if not (move(str(out), str(stage.parent / "previous"), None, None, 0, tx)
                    and move(str(stage), str(out), None, None, 0, tx) and ktm.CommitTransaction(tx)):
                error = ctypes.WinError(ctypes.get_last_error())
                ktm.RollbackTransaction(tx)
                raise error
        finally:
            kernel.CloseHandle(tx)
    else:
        libc = ctypes.CDLL(None, use_errno=True)
        left, right = os.fsencode(stage), os.fsencode(out)
        if sys.platform == "darwin":
            rc = libc.renamex_np(left, right, 2)  # RENAME_SWAP
        elif hasattr(libc, "renameat2"):
            rc = libc.renameat2(-100, left, -100, right, 2)  # AT_FDCWD, RENAME_EXCHANGE
        else:
            raise OSError("filesystem does not support atomic directory exchange")
        if rc:
            err = ctypes.get_errno()
            raise OSError(err, os.strerror(err), str(out))


def self_test() -> int:
    with tempfile.TemporaryDirectory(prefix="hm-oc-builder-test-") as tmp:
        base = Path(tmp).resolve()
        out = base / "bundle"
        src = base / "skills"
        skill = src / "test" / "demo" / "SKILL.md"
        skill.parent.mkdir(parents=True)
        skill.write_text("---\nname: demo\ndescription: Demo skill\n---\nfirst\n", encoding="utf-8")
        args = ["--skip-npm", "--hermes-skills", str(src), "--out", str(out)]
        if main(args) or main(["--verify-only", "--out", str(out)]):
            return 1
        (out / "stale.part").write_bytes(b"old build")
        skill.write_text(skill.read_text(encoding="utf-8").replace("first", "second"), encoding="utf-8")
        if main(args) or (out / "stale.part").exists() or not verify_bundle(out):
            return 1
        previous = (out / "bundle-manifest.json").read_bytes()
        private = base / "ccpack" / "skills"
        private.mkdir(parents=True)
        if not main(args + ["--hermes-skills", str(private)]) or (out / "bundle-manifest.json").read_bytes() != previous:
            return 1
        (out / "skills/test/demo/SKILL.md").write_bytes(b"changed")
        if verify_bundle(out) or not main(["--out", str(out), "--skip-npm", "--skip-skills"]):
            return 1
        if (out / "bundle-manifest.json").read_bytes() != previous:
            return 1
        if main(args):
            return 1
        index = out / "SHA256SUMS"
        index.write_bytes(index.read_bytes() + b"\n")
        if verify_bundle(out):
            return 1
    log("self-test passed")
    return 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Build the OpenClaw %s offline bundle (npm cache + adapted skills)." % VERSION)
    ap.add_argument("--out", type=Path, default=REPO_ROOT.joinpath("vendor", "openclaw-bundle"))
    ap.add_argument("--platforms", default=",".join(PLATFORMS), help="comma list: " + ", ".join(PLATFORMS))
    ap.add_argument("--hermes-skills", type=Path, action="append", default=[],
                    help="Hermes skills directory (repeatable); default: vendor/hermes-bundle/skills or a download")
    ap.add_argument("--cache-layout", choices=("tar", "dir"), default="tar",
                    help="tar (default): one npm-cache.tar, safe for long Windows paths; dir: the npm-cache/ directory")
    ap.add_argument("--skip-npm", action="store_true", help="do not build the npm cache (keeps an existing one)")
    ap.add_argument("--skip-skills", action="store_true", help="do not build skills (keeps existing ones)")
    ap.add_argument("--verify-only", action="store_true", help="verify an existing bundle against SHA256SUMS and exit")
    ap.add_argument("--self-test", action="store_true", help="exercise clean publication and integrity checking offline")
    args = ap.parse_args(argv)
    if args.self_test:
        return self_test()

    platforms = [p.strip() for p in args.platforms.split(",") if p.strip()]
    unknown = [p for p in platforms if p not in PLATFORMS]
    if unknown or not platforms:
        print("error: unknown platform(s): %s" % ", ".join(unknown or ["<none>"]), file=sys.stderr)
        return 2
    converter = load_converter()
    try:
        out = converter.checked_path(args.out).resolve()
        if args.verify_only:
            return 0 if verify_bundle(out) else 1
        if out in (Path.cwd(), *Path.cwd().parents, Path.home(), *Path.home().parents):
            raise ValueError("refusing to replace a working or home directory: %s" % out)
        previous = {}
        listed = {}
        output_stat = out.lstat() if out.exists() else None
        if output_stat is not None and any(out.iterdir()):
            # Establish ownership before replacing a tree. A full rebuild can repair even a broken index.
            marker = converter.checked_path(out / "bundle-manifest.json")
            if json.loads(marker.read_bytes()).get("component") != COMPONENT:
                raise ValueError("refusing to replace an unrelated directory: %s" % out)
            keep_cache = args.skip_npm and any(os.path.lexists(out / p) for p in ("npm-cache", CACHE_TAR))
            if keep_cache or (args.skip_skills and os.path.lexists(out / "skills")):
                previous, listed = read_index(out)
        for src in args.hermes_skills:
            src = converter.validate_source_tree(src)
            if converter.inside(out, src) or converter.inside(src, out):
                raise ValueError("unsafe or missing --hermes-skills directory: %s" % src)
        out.parent.mkdir(parents=True, exist_ok=True)
        log("%s -> %s (platforms: %s; cache layout: %s)" % (PACKAGE, out, ", ".join(platforms), args.cache_layout))
        with tempfile.TemporaryDirectory(prefix=".openclaw-", dir=out.parent) as temp:
            work = Path(temp)
            stage = work / "bundle"
            stage.mkdir()
            if not args.skip_npm:
                prewarm_npm_cache(stage, platforms, args.cache_layout)
            elif previous:
                retain_parts(out, stage, ("npm-cache", CACHE_TAR), listed)
                platforms = previous["platforms"]
            report = None
            if not args.skip_skills:
                report = build_skills(stage, args.hermes_skills, work)
            elif previous:
                retain_parts(out, stage, ("skills",), listed)
                skills = previous["skills"]
                if skills["present"]:
                    report = {"converted": [{"dst": d} for d in skills["converted"]], "skipped": skills["skipped"]}
            write_manifest(stage, platforms, report, has_npm_cache(stage))
            if not verify_bundle(stage):
                raise ValueError("staged bundle did not verify")
            exchange_directories(stage, out, output_stat)
    except (RuntimeError, OSError, SystemExit, KeyError, ValueError, TypeError, tarfile.TarError, converter.SkillError) as exc:
        log("! FAILED: %s" % exc)
        return 1
    log("published verified bundle")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
