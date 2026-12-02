#!/usr/bin/env python3
"""Build vendor/opencode-bundle: the official OpenCode v2.4.3 standalone CLI archives for offline / S3 delivery.

Fetches ``opencode-windows-x64.zip``, ``opencode-darwin-arm64.zip`` and ``opencode-darwin-x64.zip`` from the
``anomalyco/opencode`` release ``v2.4.3``, verifies each archive against the release's official ``SHA256SUMS``
AND against the SHA-256 pinned below (the same values scripts/windows/opencode.ps1 and scripts/macos/opencode.sh
verify at install time), then writes ``bundle-manifest.json`` and a bundle-level ``SHA256SUMS``.

The archives are stored unmodified: install scripts verify the pinned archive hash before unpacking, so the trust
anchor is the installer itself, not this bundle.

Usage:
  python tools/build-opencode-bundle.py                        # all three platforms -> vendor/opencode-bundle
  python tools/build-opencode-bundle.py --platforms win32-x64  # one platform
  python tools/build-opencode-bundle.py --from-dir <dir>       # take archives + SHA256SUMS from a local directory
  python tools/build-opencode-bundle.py --verify-only          # re-check an existing bundle, no network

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
import urllib.request
import zipfile
from pathlib import Path

VERSION = "2.4.3"
REPO = "anomalyco/opencode"
BASE_URL = "https://github.com/%s/releases/download/v%s" % (REPO, VERSION)
COMPONENT = "opencode"

# platform -> (asset, archive sha256 from the release SHA256SUMS, archive bytes, binary inside, binary sha256, binary bytes)
ASSETS = {
    "win32-x64": ("opencode-windows-x64.zip",
                  "4b78df40b66b70bb1f7c02690294d4a0467c38f4563b2f35309b402bc77ad92d", 132301057,
                  "opencode.exe", "fe1f4ea81aae4936aa0c0a8f83c921fe8284aedc50ab23e64c987e2c65b00f1a", 278918024),
    "darwin-arm64": ("opencode-darwin-arm64.zip",
                     "81a7abcf4587e2d48ff814206a41ae9ff3937efec155eb4e74d4ba034e678233", 114965807,
                     "opencode", "2e6df47d81d3e5783a4d559ae9d502efe6f62c0a29a9497daa931106366c10f8", 240574528),
    "darwin-x64": ("opencode-darwin-x64.zip",
                   "59b31589021b96f6817e04c6e4d0ca5ee929233a39e11aec35f1fb89b8277aac", 115157388,
                   "opencode", "524fac8caf2b0c5c07c80b865e48bbfa9c64fd34e5ad085fe6b76d86de348d63", 243325280),
}
REPO_ROOT = Path(__file__).resolve().parent.parent


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def download(url: str, dest: Path) -> None:
    tmp = dest.with_name(dest.name + ".part")
    req = urllib.request.Request(url, headers={"User-Agent": "hamidun-setup-bundle-builder"})
    with urllib.request.urlopen(req, timeout=120) as resp, open(tmp, "wb") as out:
        shutil.copyfileobj(resp, out, 1 << 20)
    os.replace(tmp, dest)


def parse_sums(text: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for line in text.splitlines():
        parts = line.strip().split(None, 1)
        if len(parts) == 2 and len(parts[0]) == 64:
            out[parts[1].lstrip("*").strip()] = parts[0].lower()
    return out


def inner_binary_ok(archive: Path, member: str, want_sha: str, want_bytes: int) -> bool:
    with zipfile.ZipFile(archive) as z:
        names = z.namelist()
        if names != [member]:
            print("  ! %s: unexpected archive content %r" % (archive.name, names[:5]))
            return False
        h = hashlib.sha256()
        n = 0
        with z.open(member) as fh:
            for chunk in iter(lambda: fh.read(1 << 20), b""):
                h.update(chunk)
                n += len(chunk)
    return n == want_bytes and h.hexdigest() == want_sha


def write_manifest(out: Path, platforms: list[str], upstream_sums_sha: str) -> None:
    files = []
    for plat in platforms:
        asset, sha, size, member, member_sha, member_size = ASSETS[plat]
        files.append({"path": asset, "platform": plat, "bytes": size, "sha256": sha,
                      "binary": {"path": member, "bytes": member_size, "sha256": member_sha}})
    files.sort(key=lambda f: f["path"])
    manifest = {
        "schema": 1, "component": COMPONENT, "version": VERSION,
        "source": "https://github.com/%s/releases/tag/v%s" % (REPO, VERSION),
        "builtAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "upstreamSha256Sums": {"file": "SHA256SUMS", "url": BASE_URL + "/SHA256SUMS", "sha256": upstream_sums_sha},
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
            print("  ! binary inside %s does not match the pinned SHA-256" % asset)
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
    ap = argparse.ArgumentParser(description="Build the OpenCode v%s offline bundle." % VERSION)
    ap.add_argument("--out", type=Path, default=REPO_ROOT / "vendor" / "opencode-bundle")
    ap.add_argument("--platforms", default=",".join(ASSETS), help="comma list: " + ", ".join(ASSETS))
    ap.add_argument("--from-dir", type=Path, help="local directory with the archives and SHA256SUMS (no network)")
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
        print("[opencode-bundle] verifying %s" % out)
        return 0 if verify_bundle(out, platforms, deep) else 1

    out.mkdir(parents=True, exist_ok=True)
    print("[opencode-bundle] OpenCode v%s -> %s" % (VERSION, out))

    # 1. Official SHA256SUMS of the release: every pinned hash must agree with it (a drifted pin fails the build).
    try:
        if args.from_dir:
            sums_bytes = (args.from_dir / "SHA256SUMS").read_bytes()
        else:
            sums_tmp = out / ".upstream-SHA256SUMS"
            download(BASE_URL + "/SHA256SUMS", sums_tmp)
            sums_bytes = sums_tmp.read_bytes()
            sums_tmp.unlink()
    except Exception as exc:
        print("  ! cannot read the official SHA256SUMS: %s" % exc)
        return 1
    upstream = parse_sums(sums_bytes.decode("utf-8", "replace"))
    upstream_sha = hashlib.sha256(sums_bytes).hexdigest()
    for plat in platforms:
        asset, sha = ASSETS[plat][0], ASSETS[plat][1]
        if upstream.get(asset) != sha:
            print("  ! pinned SHA-256 of %s disagrees with the official SHA256SUMS (%s vs %s)" % (asset, sha, upstream.get(asset)))
            return 1
    print("  official SHA256SUMS agrees with the pinned hashes (sha256 %s)" % upstream_sha)

    # 2. Archives: reuse a verified local copy, otherwise fetch.
    for plat in platforms:
        asset, sha, size = ASSETS[plat][0], ASSETS[plat][1], ASSETS[plat][2]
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
    write_manifest(out, platforms, upstream_sha)
    print("[opencode-bundle] done: %d archive(s), bundle-manifest.json + SHA256SUMS written" % len(platforms))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
