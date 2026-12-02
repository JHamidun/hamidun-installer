#!/usr/bin/env python3
"""Build vendor/kimi-bundle: the official Kimi Code CLI 2.8.1 standalone binaries for offline / S3 delivery.

Fetches ``kimi-code-win32-x64.zip``, ``kimi-code-darwin-arm64.tar.gz`` and ``kimi-code-darwin-x64.tar.gz`` from the
``MoonshotAI/kimi-code`` release ``@moonshot-ai/kimi-code@2.8.1``, verifies each archive against its official
``<asset>.sha256`` AND against the SHA-256 pinned below (the same values scripts/windows/kimi-harness.ps1 and
scripts/macos/kimi-harness.sh verify at install time), checks the binary inside against the checksum published in the
release ``manifest.json``, then writes ``bundle-manifest.json`` and a bundle-level ``SHA256SUMS``.

The legacy Python ``kimi-cli`` (PyPI) is archived upstream and is never used here.

Usage:
  python tools/build-kimi-bundle.py                        # all three platforms -> vendor/kimi-bundle
  python tools/build-kimi-bundle.py --platforms win32-x64  # one platform
  python tools/build-kimi-bundle.py --from-dir <dir>       # take archives + .sha256 files from a local directory
  python tools/build-kimi-bundle.py --verify-only          # re-check an existing bundle, no network

Exit codes: 0 - bundle complete and verified; 1 - download or verification failure; 2 - bad arguments.
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
import shutil
import sys
import tarfile
import urllib.request
import zipfile
from pathlib import Path

VERSION = "2.8.1"
REPO = "MoonshotAI/kimi-code"
TAG = "@moonshot-ai/kimi-code@" + VERSION
BASE_URL = "https://github.com/%s/releases/download/%%40moonshot-ai/kimi-code%%40%s" % (REPO, VERSION)
COMPONENT = "kimi"

# platform -> (asset, archive sha256 from <asset>.sha256, archive bytes, binary inside,
#              binary sha256 from the release manifest.json, binary bytes)
ASSETS = {
    "win32-x64": ("kimi-code-win32-x64.zip",
                  "0e5833201b9d3885e95bfbf44b1d1391b87f65ddec4016ebff056aa0b8efd95e", 57235926,
                  "kimi.exe", "730057d60c1b0b1b1003a6aa92aea6503ac30431328476750050bc66a018343a", 163003680),
    "darwin-arm64": ("kimi-code-darwin-arm64.tar.gz",
                     "39582deb22cb9c5a2127b3cfea28816b0f928b3b8e5506cc3c7db8bbcebfae63", 61367668,
                     "kimi", "3615f959e5fa46df1a46cedbe2be8628809a2977ca2c5ce1c0115fe40585e768", 191589952),
    "darwin-x64": ("kimi-code-darwin-x64.tar.gz",
                   "96a171e93d224481f5b7f86d8fb6c78b51f035530518cd0046e64cca322f987a", 62620835,
                   "kimi", "55b94927809f59bf3daae96f849b899141445d816230710e7006ebbc42eb3bdd", 193940032),
}
REPO_ROOT = Path(__file__).resolve().parent.parent


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def stream_sha256(fh) -> tuple[str, int]:
    h = hashlib.sha256()
    n = 0
    for chunk in iter(lambda: fh.read(1 << 20), b""):
        h.update(chunk)
        n += len(chunk)
    return h.hexdigest(), n


def download(url: str, dest: Path) -> None:
    tmp = dest.with_name(dest.name + ".part")
    req = urllib.request.Request(url, headers={"User-Agent": "hamidun-setup-bundle-builder"})
    with urllib.request.urlopen(req, timeout=120) as resp, open(tmp, "wb") as out:
        shutil.copyfileobj(resp, out, 1 << 20)
    os.replace(tmp, dest)


def first_hash(text: str) -> str:
    for token in text.split():
        if len(token) == 64 and all(c in "0123456789abcdefABCDEF" for c in token):
            return token.lower()
    return ""


def inner_binary_ok(archive: Path, member: str, want_sha: str, want_bytes: int) -> bool:
    """The archive holds exactly one regular file (the CLI binary) and it is the published build."""
    if archive.name.endswith(".zip"):
        with zipfile.ZipFile(archive) as z:
            if z.namelist() != [member]:
                print("  ! %s: unexpected archive content %r" % (archive.name, z.namelist()[:5]))
                return False
            with z.open(member) as fh:
                digest, size = stream_sha256(fh)
    else:
        with tarfile.open(archive, "r:gz") as t:
            members = t.getmembers()
            if len(members) != 1 or members[0].name != member or not members[0].isfile():
                print("  ! %s: unexpected archive content %r" % (archive.name, [m.name for m in members[:5]]))
                return False
            digest, size = stream_sha256(t.extractfile(members[0]))
    return size == want_bytes and digest == want_sha


def write_manifest(out: Path, platforms: list[str]) -> None:
    files = []
    for plat in platforms:
        asset, sha, size, member, member_sha, member_size = ASSETS[plat]
        files.append({"path": asset, "platform": plat, "bytes": size, "sha256": sha,
                      "binary": {"path": member, "bytes": member_size, "sha256": member_sha}})
    files.sort(key=lambda f: f["path"])
    manifest = {
        "schema": 1, "component": COMPONENT, "version": VERSION, "tag": TAG,
        "source": "https://github.com/%s/releases/tag/%s" % (REPO, TAG.replace("@", "%40")),
        "builtAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "platforms": platforms, "files": files,
    }
    with open(out / "SHA256SUMS", "w", encoding="utf-8", newline="\n") as fh:
        for f in files:
            fh.write("%s  %s\n" % (f["sha256"], f["path"]))
    with open(out / "bundle-manifest.json", "w", encoding="utf-8", newline="\n") as fh:
        json.dump(manifest, fh, indent=2, ensure_ascii=False)
        fh.write("\n")


def verify_bundle(out: Path, platforms: list[str], deep: bool) -> bool:
    ok = True
    for plat in platforms:
        asset, sha, size, member, member_sha, member_size = ASSETS[plat]
        p = out / asset
        if not p.is_file() or p.is_symlink():
            print("  ! missing: %s" % asset)
            ok = False
            continue
        got = sha256_file(p)
        if p.stat().st_size != size or got != sha:
            print("  ! SHA-256 MISMATCH: %s\n      expected %s\n      actual   %s" % (asset, sha, got))
            ok = False
            continue
        if deep and not inner_binary_ok(p, member, member_sha, member_size):
            print("  ! binary inside %s does not match the release manifest checksum" % asset)
            ok = False
            continue
        print("  ok %s (%s, %d bytes)" % (asset, plat, size))
    return ok


def prune_other_platforms(out: Path, platforms: list[str]) -> None:
    """A bundle built for some platforms must not carry archives of the others (they would ride along into the
    published zip). Only files named exactly like this component's own release assets are removed."""
    keep = {ASSETS[p][0] for p in platforms}
    for plat, spec in ASSETS.items():
        stale = out / spec[0]
        if spec[0] not in keep and stale.is_file() and not stale.is_symlink():
            stale.unlink()
            print("  removed %s (%s is not part of this bundle)" % (spec[0], plat))


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Build the Kimi Code CLI %s offline bundle." % VERSION)
    ap.add_argument("--out", type=Path, default=REPO_ROOT / "vendor" / "kimi-bundle")
    ap.add_argument("--platforms", default=",".join(ASSETS), help="comma list: " + ", ".join(ASSETS))
    ap.add_argument("--from-dir", type=Path, help="local directory with the archives and .sha256 files (no network)")
    ap.add_argument("--verify-only", action="store_true", help="verify an existing bundle and exit (no network)")
    ap.add_argument("--skip-inner-check", action="store_true", help="do not hash the binary inside each archive")
    args = ap.parse_args(argv)

    platforms = [p.strip() for p in args.platforms.split(",") if p.strip()]
    unknown = [p for p in platforms if p not in ASSETS]
    if unknown or not platforms:
        print("error: unknown platform(s): %s" % ", ".join(unknown or ["<none>"]), file=sys.stderr)
        return 2
    out: Path = args.out
    deep = not args.skip_inner_check

    if args.verify_only:
        print("[kimi-bundle] verifying %s" % out)
        return 0 if verify_bundle(out, platforms, deep) else 1

    out.mkdir(parents=True, exist_ok=True)
    print("[kimi-bundle] Kimi Code CLI %s -> %s" % (VERSION, out))

    for plat in platforms:
        asset, sha, size = ASSETS[plat][0], ASSETS[plat][1], ASSETS[plat][2]
        # 1. Official <asset>.sha256: the pinned hash must agree with it (a drifted pin fails the build).
        try:
            if args.from_dir:
                official = first_hash((args.from_dir / (asset + ".sha256")).read_text(encoding="utf-8", errors="replace"))
            else:
                side = out / (".upstream-" + asset + ".sha256")
                download(BASE_URL + "/" + asset + ".sha256", side)
                official = first_hash(side.read_text(encoding="utf-8", errors="replace"))
                side.unlink()
        except Exception as exc:
            print("  ! cannot read the official %s.sha256: %s" % (asset, exc))
            return 1
        if official != sha:
            print("  ! pinned SHA-256 of %s disagrees with the official .sha256 (%s vs %s)" % (asset, sha, official))
            return 1
        # 2. Archive: reuse a verified local copy, otherwise fetch.
        dest = out / asset
        if dest.is_file() and dest.stat().st_size == size and sha256_file(dest) == sha:
            print("  skip %s (already present, verified)" % asset)
            continue
        try:
            if args.from_dir:
                shutil.copyfile(args.from_dir / asset, dest)
            else:
                print("  fetch %s (%.0f MiB)..." % (asset, size / 1048576.0))
                download(BASE_URL + "/" + asset, dest)
        except Exception as exc:
            print("  ! cannot fetch %s: %s" % (asset, exc))
            return 1

    # 3. Verify everything that is now in the bundle, then describe it.
    if not verify_bundle(out, platforms, deep):
        return 1
    prune_other_platforms(out, platforms)
    write_manifest(out, platforms)
    print("[kimi-bundle] done: %d archive(s), bundle-manifest.json + SHA256SUMS written" % len(platforms))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
