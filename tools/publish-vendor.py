#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
publish-vendor.py — массовая публикация vendor-артефактов как remote-компонентов.

Проходит по карте COMPONENTS (remoteId -> откуда в vendor/ + под каким префиксом
класть внутрь zip, чтобы объект повторял vendor/-раскладку 1:1) и для каждого
зовёт tools/push-component.py (тот: zip -> sha по снятым байтам -> заливка в
Reg.ru S3 + Yandex Cloud (2 зеркала) -> анонимный verify обоих -> upsert реестра).

Смысл содержимого zip = ветка vendor/ этого компонента ОТНОСИТЕЛЬНО HM_VENDOR:
git.ps1 читает $HM_VENDOR/apps/git-setup.exe => объект git несёт apps/git-setup.exe.
remote-fetch распакует архив в staging и main подставит HM_VENDOR=staging => все 18
install-скриптов работают без правок (source-agnostic через HM_VENDOR).

Использование:
    python tools/publish-vendor.py                    # все win32-компоненты, что есть в vendor/
    python tools/publish-vendor.py --platform darwin  # то же для macOS-раскладки vendor (запускать НА маке)
    python tools/publish-vendor.py --only git,node    # точечно
    python tools/publish-vendor.py --only hermes,openclaw,opencode,kimi-harness   # офлайн-бандлы (vendor/*-bundle)
    python tools/publish-vendor.py --skip-existing    # пропустить те, что уже в реестре (по remoteId+platform)
    python tools/publish-vendor.py --dry-run          # показать план, ничего не заливать

Компоненты, которых нет в локальном vendor/, помечаются SKIP (missing) и не роняют прогон.
Составные (pydeps, extension) собираются во временный staging с корректной структурой.
"""
import argparse
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
VENDOR = REPO / "vendor"
PUSH = REPO / "tools" / "push-component.py"
REGISTRY = REPO / "remote-components.json"

# remoteId -> спецификация публикации.
#   kind="single": один источник (файл/папка) + zip_prefix (путь внутри архива).
#   kind="staged": список частей (src_rel, dest_rel[, required]) — собрать staging-папку
#                  и запушить её как есть. src_rel может быть glob'ом; dest_rel,
#                  оканчивающийся на "/", = каталог назначения (имя файла сохраняется).
#                  required по умолчанию: литерал — обязателен, glob — нет; третьим
#                  элементом можно потребовать, чтобы glob дал хотя бы одно совпадение.
# name — человекочитаемое. Карты платформенные: COMPONENTS (win32) / COMPONENTS_DARWIN.
COMPONENTS = {
    "git":    {"kind": "single", "src": "apps/git-setup.exe",    "prefix": "apps",              "name": "Git for Windows"},
    "node":   {"kind": "single", "src": "apps/node-lts.msi",     "prefix": "apps",              "name": "Node.js LTS"},
    # vscode — СОСТАВНОЙ: установщик редактора + claude-code.vsix. Раньше архив вёз один
    # vscode-setup.exe, а vsix панели Claude ехал только в архиве «extension», который ставит
    # панель ТОЛЬКО в Cursor (extension.ps1) и качается лишь при выбранном Cursor. В lite
    # vscode.ps1 вшитого vsix не находил никогда, и панель Claude в VS Code шла только из
    # Marketplace через планировщик — две точки отказа; отсюда главный красный пункт
    # телеметрии. vscode.ps1 читает $HM_VENDOR/apps/claude-code.vsix — путь внутри архива тот
    # же. Обе части обязательны: архив без vsix вернул бы lite к Marketplace молча.
    # chatgpt.vsix (Codex, ~340 МБ) сюда НЕ кладём: Codex необязателен, его отсутствие —
    # частичный успех (vscode.ps1, код 121), а не повод раздувать архив каждому.
    # Русский языковой пакет (несколько МБ) едет здесь же: vscode.ps1 ставит его тем же
    # де-элевированным путём, а vscode-settings.ps1 включает locale=ru, только когда пакет
    # на диске. Пакет подобран под минор вшитого vscode-setup.exe (tools/fetch-vendor.ps1),
    # поэтому публикуются они только вместе.
    "vscode": {"kind": "staged", "parts": [("apps/vscode-setup.exe", "apps/vscode-setup.exe"),
                                           ("apps/claude-code.vsix", "apps/claude-code.vsix"),
                                           ("apps/vscode-language-pack-ru.vsix", "apps/vscode-language-pack-ru.vsix")],
               "name": "Visual Studio Code + панель Claude Code + русский интерфейс (vsix)"},
    "cursor": {"kind": "single", "src": "apps/cursor-setup.exe", "prefix": "apps",              "name": "Cursor"},
    "claude": {"kind": "single", "src": "npm-cache",             "prefix": "npm-cache",         "name": "Claude Code CLI (npm-cache)"},
    "uv":     {"kind": "single", "src": "apps/uv",               "prefix": "apps/uv",           "name": "uv (Astral)"},
    "mascot": {"kind": "single", "src": "apps/claude-mascot",    "prefix": "apps/claude-mascot","name": "Claude Mascot"},
    # handy — БЫЛ ПРОПУЩЕН, и это молча ломало lite-издание. Артефакт лежит в vendor
    # (apps/handy-setup.exe), гейт целостности на него есть (vendor/checksums.json), и
    # install-скрипт есть (scripts/windows/handy.ps1) — но записи в реестре докачки не
    # было, поэтому loadRemoteMaps (src/main.js) НЕ считал компонент удалённым, а
    # build-lite.js кладёт в vendor-lite только uv+курс+checksums. Итог для человека,
    # выбравшего «Handy» в лёгком издании: handy.ps1 не находит установщик и уходит в
    # graceful skip (exit 120) — компонент просто не появляется, без объяснения.
    # ВНИМАНИЕ ПРИ ПУБЛИКАЦИИ: components.json показывает handy на win32 И darwin. Как
    # только запись win32 попадёт в реестр, lite на macOS начнёт считать handy удалённым
    # (авто-remote по id) и упрётся в «нет сборки для платформы», если darwin-записи нет.
    # Значит win32 и darwin публикуются ПАРОЙ (darwin — на маке, из apps/handy-macos-*.dmg).
    "handy":  {"kind": "single", "src": "apps/handy-setup.exe",  "prefix": "apps",              "name": "Handy (голосовой ввод)"},
    # nomad — составной: дерево + манифест целостности (nomad.ps1 верифицирует его
    # fail-closed перед uv tool install). nomad-src.sha256 генерит fetch-vendor.ps1 —
    # публиковать nomad ТОЛЬКО после свежего fetch:vendor (иначе required-part упадёт).
    # nomad-profile.sha256 (манифест профиля, тот же рецепт Get-HmTreeSha256) едет рядом с
    # профилем: в офлайн-сборке он лежит в vendor\ около nomad-profile, в lite без него
    # проверять профиль было бы нечем — раскладка докачки обязана повторять vendor 1:1.
    "nomad":  {"kind": "staged", "parts": [("nomad-src", "nomad-src"),
                                           ("nomad-src.sha256", "nomad-src.sha256"),
                                           ("nomad-profile", "nomad-profile", False),
                                           ("nomad-profile.sha256", "nomad-profile.sha256", False)],
               "name": "Nomad (source + integrity manifest)"},
    "config": {"kind": "single", "src": "config-pack",           "prefix": "config-pack",       "name": "Claude config pack"},
    # playwright-browsers НЕ публикуем: компонента с таким id нет в components.json, а
    # loadRemoteMaps (main.js) выводит remote строго по id компонентов — запись реестра была
    # недостижима, install-скрипта scripts/windows/playwright-browsers.ps1 не существует.
    # Браузеры ставит pydeps.ps1 онлайн (`python -m playwright install chromium`) с честным
    # предупреждением при сбое. Если однажды понадобится офлайн — класть их ЧАСТЬЮ pydeps
    # (parts + перепубликация), а не отдельным remoteId.
    # Составные: собираем staging с точной структурой, пушим папку без префикса.
    # requirements.txt ЕДЕТ ВНУТРИ архива: в lite config-pack не вшит и не попадает в
    # staging pydeps, поэтому список пакетов был недостижим НИ ОДНИМ путём и компонент
    # уходил в graceful skip (пакеты не ставились вообще). Путь внутри zip совпадает с
    # тем, что резолвит vendorPick/HM_BUNDLED_CONFIG → pydeps.ps1 находит его без правок.
    "pydeps": {"kind": "staged", "parts": [("apps/python-setup.exe", "apps/python-setup.exe"),
                                           ("pywheels",              "pywheels"),
                                           ("config-pack/requirements.txt", "config-pack/requirements.txt")],
               "name": "Python + wheels (pydeps)"},
    # chatgpt.vsix СЮДА НЕ КЛАДЁМ (был glob apps/*.vsix = +338 МБ на каждого lite-юзера):
    # extension.ps1 читает только claude-code.vsix и шрифт, а единственный потребитель
    # chatgpt.vsix — vscode.ps1 — работает со staging СВОЕГО компонента (vscode), куда
    # архив extension не попадает. В lite Codex ставится из Marketplace.
    "extension": {"kind": "staged", "parts": [("apps/claude-code.vsix", "apps/claude-code.vsix"),
                                              ("apps/JetBrainsMono-Regular.ttf", "apps/JetBrainsMono-Regular.ttf")],  # шрифт: в lite HM_VENDOR=staging, из vendor-lite недостижим
                  "name": "VS Code extensions (Claude Code + шрифт)"},
}


def _bundle_spec(bundle_dir, name):
    """Офлайн-бандл AI DriverPack как remote-компонент: vendor/<bundle_dir>/ едет в zip под
    тем же префиксом <bundle_dir>/ (у пользователя — $HM_VENDOR/<bundle_dir>/…, раскладка 1:1
    с офлайн-vendor), рядом — необязательный манифест дерева vendor/<bundle_dir>.sha256.
    Нет каталога в vendor/ — компонент уходит в SKIP (бандлы собираются своими треками и
    появляются не во всех сборках); каталог есть, а install-скрипта нет — push-component
    откажет (реестр не получит недостижимую запись)."""
    return {"kind": "staged", "optional": True, "require_dir": bundle_dir,
            "parts": [(bundle_dir, bundle_dir, False),
                      (bundle_dir + ".sha256", bundle_dir + ".sha256", False)],
            "name": name}


# Новые офлайн-бандлы (Hamidun Setup v3): content-addressed ключи и два зеркала (REGRU_S3 +
# YCLOUD_S3) — ровно как у git/node/vscode, общий путь push-component.py. remoteId == id
# компонента в components.json: в lite main.js выводит remote по наличию записи в реестре.
# Публиковать ПАРОЙ win32 + darwin: запись одной платформы делает компонент удалённым на обеих
# (авто-remote по id), и на второй он упирается в «нет сборки для платформы» — build-lite.js
# это ловит до сборки.
BUNDLES = {
    "hermes":       _bundle_spec("hermes-bundle",   "Hermes Agent (офлайн-бандл: исходник + колёса + скиллы)"),
    "openclaw":     _bundle_spec("openclaw-bundle", "OpenClaw (офлайн-бандл: npm-кэш CLI + Gateway)"),
    "opencode":     _bundle_spec("opencode-bundle", "OpenCode CLI (офлайн-бандл)"),
    "kimi-harness": _bundle_spec("kimi-bundle",     "Kimi Code (офлайн-бандл)"),
}
COMPONENTS.update(BUNDLES)

# macOS-раскладка (имена — ИЗ tools/fetch-vendor-mac.sh; читают их scripts/macos/*.sh
# через $HM_VENDOR). Публикуется НА маке, после `bash tools/fetch-vendor-mac.sh`.
#
# ПОЧЕМУ ОБЕ АРХИТЕКТУРЫ В ОДНОМ АРХИВЕ: dmg универсальный (arm64 + x86_64), а запись
# реестра выбирается ТОЛЬКО по platform (remote-fetch.pickEntry не знает про arch) —
# значит arch-специфичные артефакты (git-macos-<arch>.tar.gz, claude-code-<arch>.vsix)
# едут парой, и install-скрипт берёт свой через arch_tag. Отсюда glob'ы в parts.
#
# uv В КАРТЕ НЕТ СОЗНАТЕЛЬНО: он bundled-only (main.js BUNDLED_ONLY={uv}) — едет внутри
# lite-dmg (vendor-lite), remote-запись для него была бы недостижима.
COMPONENTS_DARWIN = {
    # git: dugite-native, две арх-сборки (git.sh: $HM_VENDOR/apps/git-macos-$(arch_tag).tar.gz)
    # glob НЕ обязателен: нет ни одного тарболла → компонент целиком уходит в SKIP
    # (как git в win-карте), а не роняет прогон; одна арх без другой публикуется как есть —
    # у второй арх git.sh штатно уходит в CLT-фолбэк (см. fetch-vendor-mac.sh: там это warn).
    "git":    {"kind": "staged", "parts": [("apps/git-macos-*.tar.gz", "apps/")],
               "name": "Git for macOS (dugite, arm64+x64)"},
    "node":   {"kind": "single", "src": "apps/node.pkg",   "prefix": "apps",              "name": "Node.js LTS (macOS pkg)"},
    # vscode.sh ставит редактор из apps/vscode.zip (darwin-universal), расширения —
    # свой vsix при наличии, иначе Marketplace (в lite — Marketplace, как на Windows).
    "vscode": {"kind": "single", "src": "apps/vscode.zip", "prefix": "apps",              "name": "Visual Studio Code (macOS)"},
    "cursor": {"kind": "single", "src": "apps/cursor.dmg", "prefix": "apps",              "name": "Cursor (macOS dmg)"},
    "claude": {"kind": "single", "src": "npm-cache",       "prefix": "npm-cache",         "name": "Claude Code CLI (npm-cache)"},
    "mascot": {"kind": "single", "src": "apps/claude-mascot", "prefix": "apps/claude-mascot", "name": "Claude Mascot (macOS)"},
    # nomad — как на Windows: дерево + манифест целостности (nomad.sh верифицирует
    # fail-closed ДО uv tool install). nomad-src.sha256 генерит fetch-vendor-mac.sh —
    # публиковать ТОЛЬКО после свежего фетча, иначе обязательная часть отсутствует.
    # nomad-profile.sha256 — тоже из fetch-vendor-mac.sh (hm_tree_sha256 профиля).
    "nomad":  {"kind": "staged", "parts": [("nomad-src", "nomad-src"),
                                           ("nomad-src.sha256", "nomad-src.sha256"),
                                           ("nomad-profile", "nomad-profile", False),
                                           ("nomad-profile.sha256", "nomad-profile.sha256", False)],
               "name": "Nomad (source + integrity manifest)"},
    "config": {"kind": "single", "src": "config-pack",     "prefix": "config-pack",       "name": "Claude config pack"},
    # handy: пара к win32-записи. Записи здесь не было вовсе — при том что win-карта
    # прямо предписывает публиковать обе платформы ПАРОЙ, а components.json показывает
    # handy и на darwin. Итог: release-check держал блокер, а в lite-издании на маке
    # компонент был недостижим — не вшит и качать неоткуда.
    # Обе арх ОБЯЗАТЕЛЬНЫ как группа (True): universal-сборки Handy не даёт, онлайн-
    # фолбэка у компонента нет. Публиковать половину — значит завести запись в реестре,
    # которая для второй архитектуры молча не сработает; лучше честный отказ публикации.
    "handy":  {"kind": "staged", "parts": [("apps/handy-macos-*.dmg", "apps/", True)],
               "name": "Handy (голосовой ввод, arm64+x64)"},
    # pydeps: как в win32 — установщик Python + колёса + requirements.txt ВНУТРИ архива
    # (в lite config-pack не вшит, а pydeps.sh читает список пакетов через HM_VENDOR).
    "pydeps": {"kind": "staged", "parts": [("apps/python.pkg",               "apps/python.pkg"),
                                           ("pywheels",                      "pywheels"),
                                           ("config-pack/requirements.txt",  "config-pack/requirements.txt")],
               "name": "Python + wheels (pydeps, macOS)"},
    # extension: claude-code-<arch>.vsix (обе арх — обязательны как группа) + шрифт.
    # chatgpt-*.vsix СЮДА НЕ КЛАДЁМ (та же логика, что на Windows: его читает только
    # vscode.sh из СВОЕГО staging, а в lite Codex ставится из Marketplace).
    "extension": {"kind": "staged", "parts": [("apps/claude-code-*.vsix",           "apps/", True),
                                              ("apps/JetBrainsMono-Regular.ttf",    "apps/JetBrainsMono-Regular.ttf")],
                  "name": "VS Code extensions (Claude Code + шрифт, macOS)"},
}
# Те же бандлы, что на Windows (макоc-раскладку внутри каталога решает сборщик бандла:
# arch-специфичное — парой arm64 + x64 внутри одного архива, как git/uv выше).
COMPONENTS_DARWIN.update({rid: dict(spec, name=spec["name"] + " (macOS)") for rid, spec in BUNDLES.items()})

PLATFORM_MAPS = {"win32": COMPONENTS, "darwin": COMPONENTS_DARWIN}


def load_registry_ids():
    if not REGISTRY.exists():
        return set()
    reg = json.loads(REGISTRY.read_text(encoding="utf-8"))
    return {(c.get("remoteId"), c.get("platform")) for c in reg.get("components", [])}


def run_push(remote_id, source, name, zip_prefix=None, dry=False, platform="win32"):
    cmd = [sys.executable, str(PUSH), remote_id, str(source), "--platform", platform, "--name", name]
    if zip_prefix:
        cmd += ["--zip-prefix", zip_prefix]
    if dry:
        cmd += ["--dry-run"]
    print(f"\n>>> {' '.join(str(c) for c in cmd)}")
    return subprocess.call(cmd)


# Load the sibling CLI by its absolute path (the scripts also run outside the repo).
_push_spec = importlib.util.spec_from_file_location("hm_push_component", PUSH)
pack = importlib.util.module_from_spec(_push_spec)
_push_spec.loader.exec_module(pack)


def stage_composite(spec):
    stage = Path(tempfile.mkdtemp(prefix="pubvendor_stage_")).resolve()
    try:
        if _stage_parts(spec, stage):
            return stage
    except BaseException:
        shutil.rmtree(stage)
        raise
    shutil.rmtree(stage)
    return None


def _stage_parts(spec, stage):
    root = pack.checked_source(VENDOR)
    staged_any = False
    for part in spec["parts"]:
        src_rel, dest_rel = part[0], part[1]
        is_glob = any(ch in src_rel for ch in "*?[")
        # Обязательность: литерал — всегда, glob — только если помечен явно третьим
        # элементом (напр. claude-code-*.vsix: имя арх-зависимо, но хотя бы одна
        # сборка обязана быть, иначе уедет extension без панели Claude).
        required = part[2] if len(part) > 2 else (not is_glob)
        pattern = Path(src_rel)
        if pattern.is_absolute() or ".." in pattern.parts:
            raise ValueError(f"source pattern outside vendor: {src_rel}")
        # Check literal ancestors before the glob (including an optional missing match).
        base = root
        for name in pattern.parts:
            if any(ch in name for ch in "*?["):
                break
            base = base / name
            if pack._is_link(base):
                raise ValueError(f"symlink/reparse point in vendor source: {base}")
        matches = sorted(root.glob(src_rel)) if is_glob else ([base] if base.exists() else [])
        # Молчаливый silent-skip публиковал бы неполный составной артефакт
        # (напр. extension без claude-code.vsix) с кодом 0.
        if required and not matches:
            raise SystemExit(f"[fail] {spec['name']}: обязательная часть отсутствует в vendor/: {src_rel}")
        for m in matches:
            if dest_rel.endswith("/"):
                dst = stage / dest_rel / m.name
            else:
                dst = stage / dest_rel
            src_path = pack.checked_source(m, root=root)
            dst.parent.mkdir(parents=True, exist_ok=True)
            if src_path.is_dir():
                files, _ = pack._walk_regular_files(src_path)
                dst.mkdir(parents=True, exist_ok=True)
                for src_file in files:
                    target = dst / src_file.relative_to(src_path)
                    target.parent.mkdir(parents=True, exist_ok=True)
                    pack.copy_source(src_file, target)
            else:
                pack.copy_source(src_path, dst)
            staged_any = True
    return staged_any


def main():
    ap = argparse.ArgumentParser(description="Массовая публикация vendor-артефактов как remote-компонентов (2 зеркала).")
    ap.add_argument("--only", default="", help="запятыми: git,node,pydeps… (по умолчанию — все)")
    ap.add_argument("--platform", choices=sorted(PLATFORM_MAPS), default="win32",
                    help="раскладка vendor и platform записи реестра (по умолчанию win32)")
    ap.add_argument("--skip-existing", action="store_true", help="пропустить компоненты, уже присутствующие в реестре (remoteId+platform)")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    plat = args.platform
    components = PLATFORM_MAPS[plat]
    only = {s.strip() for s in args.only.split(",") if s.strip()}
    ids = list(components.keys()) if not only else [i for i in components if i in only]
    if only - set(components):
        print(f"[warn] неизвестные id в --only для платформы {plat}: "
              f"{', '.join(sorted(only - set(components)))}", file=sys.stderr)
    print(f"[publish-vendor] платформа: {plat}; компонентов в карте: {len(components)}")

    existing = load_registry_ids()
    results = {"ok": [], "skip_missing": [], "skip_existing": [], "fail": []}

    for rid in ids:
        spec = components[rid]
        if args.skip_existing and (rid, plat) in existing:
            print(f"\n=== {rid}: уже в реестре — пропуск (--skip-existing) ===")
            results["skip_existing"].append(rid)
            continue

        if spec["kind"] == "single":
            src = VENDOR / spec["src"]
            if pack._is_link(src):
                raise ValueError(f"symlink/reparse point in vendor source: {src}")
            if not src.exists():
                print(f"\n=== {rid}: нет в vendor/ ({spec['src']}) — SKIP ===")
                results["skip_missing"].append(rid)
                continue
            rc = run_push(rid, src, spec["name"], spec.get("prefix"), args.dry_run, plat)
        else:  # staged
            need_dir = spec.get("require_dir")
            if need_dir and not (VENDOR / need_dir).is_dir():
                # Офлайн-бандл не собран в этом vendor/ (его кладёт свой сборщик) — это не
                # провал публикации, а «нечего публиковать». Один манифест без дерева НЕ
                # публикуем: запись реестра указывала бы на архив без содержимого.
                print(f"\n=== {rid}: нет vendor/{need_dir}/ — SKIP"
                      + (" (необязательный бандл)" if spec.get("optional") else "") + " ===")
                results["skip_missing"].append(rid)
                continue
            stage = stage_composite(spec)
            if not stage:
                print(f"\n=== {rid}: нет частей в vendor/ — SKIP ===")
                results["skip_missing"].append(rid)
                continue
            try:
                rc = run_push(rid, stage, spec["name"], None, args.dry_run, plat)
            finally:
                shutil.rmtree(stage, ignore_errors=True)

        (results["ok"] if rc == 0 else results["fail"]).append(rid)

    print("\n" + "=" * 60)
    print("ИТОГ ПУБЛИКАЦИИ:")
    for k, label in [("ok", "залито"), ("fail", "ПРОВАЛ"), ("skip_missing", "нет в vendor"), ("skip_existing", "уже было")]:
        if results[k]:
            print(f"  {label}: {', '.join(results[k])}")
    sys.exit(1 if results["fail"] else 0)


if __name__ == "__main__":
    main()
