#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""build-hermes-bundle.py — детерминированный сборщик офлайн-бандла Hermes Agent (Hamidun Setup v3).

ЗАЧЕМ. PyPI-пакет `hermes-agent` заморожен на 0.19.0 (июль 2026), а сам апстрим
`NousResearch/hermes-agent` ушёл на v0.23.5 и сборку wheel/sdist ЗАПРЕЩАЕТ (setup.py: guard на
bdist_wheel/sdist; поддерживаемая форма — дерево исходников + editable-установка + install-stamp.json).
Поэтому «поставить Hermes» = привезти дерево исходников закреплённого коммита, готовые колёса зависимостей
под Python 3.14 и сам Python. Этот скрипт собирает всё это в один каталог, который потом раскладывают
scripts/windows/hermes.ps1 и scripts/macos/hermes.sh — без сети (офлайн-издание) либо после докачки с Reg.ru S3.

ЧТО НА ВЫХОДЕ (vendor/hermes-bundle/):
  bundle-manifest.json                 — манифест: версии, коммит, состав, SHA-256 КАЖДОГО файла бандла
  bundle.index                         — тот же состав плоскими строками (TSV) для bash 3.2 без jq/python
  SHA256SUMS                           — `shasum -a 256 -c` по всем файлам бандла
  source/hermes-agent-<ver>-src.tar.gz — дерево исходников без tests/, evals/, website/, apps/desktop/ + install-stamp.json
  skills/<категория>/<навык>/…         — Tier A (44 встроенных) + Tier B (18 отобранных optional) навыка апстрима
  requirements/<платформа>.txt         — точный набор зависимостей (name==version --hash=sha256:…)
  wheelhouse/any/*.whl                 — чистые py3-none-any колёса (общие для всех платформ)
  wheelhouse/<платформа>/*.whl         — колёса с бинарными расширениями под cp314 этой платформы
  python/<платформа>/cpython-…tar.gz   — python-build-standalone 3.14 (install_only_stripped)

ОТКУДА ВЕРСИИ ЗАВИСИМОСТЕЙ. Не из PyPI «что свежее», а из uv.lock самого апстрима (`uv export --frozen`):
те же версии и те же SHA-256, которые апстрим проверил у себя. Каждое скачанное колесо сверяется с набором
хешей из этого lock-файла. Исключения (их нет в lock) перечислены явно: EXTRA_REQUIREMENTS, требования
[build-system] и платформенные PLATFORM_OVERRIDES — для них сверка идёт по хешу из индекса PyPI, и в манифесте
у таких колёс стоит "locked": false.

ДЕТЕРМИНИЗМ. Коммит апстрима закреплён (HERMES_COMMIT_PREFIX) и сверяется с идентификатором в самом архиве;
содержимое дерева сверяется с HERMES_TREE_SHA256; Python закреплён по SHA-256; порядок записей в tar, времена,
владельцы и режимы файлов фиксированы; в манифесте нет времени сборки. Хеши СОДЕРЖИМОГО (дерево исходников,
навыки, колёса, Python) от машины сборки не зависят. Байты самого source/*.tar.gz зависят ещё от реализации
zlib на машине сборки (zlib и zlib-ng жмут по-разному) — это обычное свойство gzip, манифест его учитывает.

ЗАПУСК:
  python tools/build-hermes-bundle.py --platform win32
  python tools/build-hermes-bundle.py --platform all
  python tools/build-hermes-bundle.py --platform darwin-arm64,darwin-x64 --out vendor/hermes-bundle
  python tools/build-hermes-bundle.py --skills-only        # только навыки + манифест (секунды после первой загрузки)
  python tools/build-hermes-bundle.py --skip-wheels        # исходники + навыки (+ Python), без колёс
  python tools/build-hermes-bundle.py --verify vendor/hermes-bundle   # перепроверить готовый бандл по манифесту

БЕЗОПАСНОСТЬ. Навыки берутся ТОЛЬКО из официального архива апстрима (skills/ и перечисленные в TIER_B пути
optional-skills/). Никаких локальных каталогов (~/.hermes, private-skills, ccpack) скрипт не читает вовсе.
Из архива ничего не исполняется: файлы читаются как данные; ссылки (symlink/hardlink), абсолютные пути и «..»
в архиве — отказ.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import gzip
import hashlib
import io
import json
import os
import platform as _platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

if sys.version_info < (3, 11):
    sys.exit("build-hermes-bundle.py: нужен Python 3.11+ (tomllib); запущен %s" % sys.version.split()[0])

import tomllib  # noqa: E402  (после проверки версии)

# ----------------------------------------------------------------------------------------------------------------------
# Закреплённые входы. Поднимая версию Hermes, меняются ВМЕСТЕ: тег, версия, префикс коммита, хеш дерева, версия конфига.
# Значения для новой версии печатает сам скрипт при несовпадении (и флаг --print-pins).
# ----------------------------------------------------------------------------------------------------------------------
HERMES_REPO = "NousResearch/hermes-agent"
HERMES_TAG = "v0.23.5"
HERMES_VERSION = "0.23.5"
HERMES_COMMIT_PREFIX = "a428f5344f77"
# SHA-256 дерева ВСЕХ обычных файлов архива тега (рецепт tree_sha256 ниже) — от gzip не зависит.
HERMES_TREE_SHA256 = "2c0b4beb453d13dde6747072034bc3709a5296ace4dbb83d4308cfcdf85bc1bb"
# Каталоги апстрима, которые не едут к ученику: тесты, эвалы, сайт документации, исходники настольного приложения.
STRIP_PREFIXES = ("tests/", "evals/", "website/", "apps/desktop/")
# Кто отвечает за обновление этого дерева (install-stamp.json → distribution): `hermes update` в дереве без .git
# сам откажется и назовёт это имя.
STEWARD = "hamidun-setup"

# Extras апстрима, которые ставятся сразу. "all" — то, что ставит официальный установщик (cron, pty, mcp, uvloop, sms,
# acp, google, web, youtube). "anthropic" — нативный провайдер Anthropic: без него в общем окружении Hermes отвечает
# «The 'anthropic' package is required for the Anthropic provider» (живой случай: пакет доставили в другое окружение).
# "edge-tts" — бесплатный голос Edge, включая русские (ru-RU-SvetlanaNeural), без докачки при первом обращении.
UPSTREAM_EXTRAS = ("all", "anthropic", "edge-tts")
# Чего нет в uv.lock апстрима, но что обязано лежать в том же окружении. Закреплено точными версиями:
# «последняя на день сборки» сделала бы бандл невоспроизводимым.
EXTRA_REQUIREMENTS = ("google-genai==3.6.1", "tenacity==9.1.4")

TIER_A_EXPECTED = 44
# Tier B — 18 навыков из optional-skills/ апстрима. Критерии отбора: работает на Windows, macOS и Linux
# (platforms: [linux, macos, windows]), не требует редкого стороннего CLI, полезен в ежедневной работе ученика.
TIER_B = (
    "autonomous-ai-agents/opencode",
    "autonomous-ai-agents/dynamic-workflow",
    "creative/excalidraw",
    "creative/design-md",
    "creative/concept-diagrams",
    "devops/docker-management",
    "finance/excel-author",
    "finance/pptx-author",
    "mcp/fastmcp",
    "mcp/mcporter",
    "productivity/live-dashboard",
    "research/rss-feeds",
    "research/llm-wiki",
    "software-development/ast-grep",
    "software-development/grill-me",
    "software-development/hermes-agent-skill-authoring",
    "software-development/subagent-driven-development",
    "web-development/publish-site",
)

PYTHON_REQUEST = "3.14"
PYTHON_STANDALONE = {
    "version": "3.14.10",
    "release": "20261026",
    "urls": (
        "https://github.com/astral-sh/python-build-standalone/releases/download/{release}/{file}",
        "https://releases.astral.sh/github/python-build-standalone/releases/download/{release}/{file}",
    ),
    "assets": {
        "win32": {
            "file": "cpython-3.14.10+20261026-x86_64-pc-windows-msvc-install_only_stripped.tar.gz",
            "sha256": "c1876a9795d3a94ee49a1499a69cd91e26ca3e2829593f93fa6e4db90d05402b",
            "exe": "python/python.exe",
        },
        "darwin-arm64": {
            "file": "cpython-3.14.10+20261026-aarch64-apple-darwin-install_only_stripped.tar.gz",
            "sha256": "95eb8c87d16af37c54e9765e31d8c56c0d8ffa9968ea0f704f73a9b83f84e9f9",
            "exe": "python/bin/python3.14",
        },
        "darwin-x64": {
            "file": "cpython-3.14.10+20261026-x86_64-apple-darwin-install_only_stripped.tar.gz",
            "sha256": "2fd8becd48cf0ff5f0a15df3c0db7cae7aa708dcaacf901bd30d6cdd6229370b",
            "exe": "python/bin/python3.14",
        },
    },
}

PLATFORMS = {
    "win32": {"uv": "x86_64-pc-windows-msvc", "os": "windows", "arch": "x86_64"},
    "darwin-arm64": {"uv": "aarch64-apple-darwin", "os": "macos", "arch": "arm64"},
    "darwin-x64": {"uv": "x86_64-apple-darwin", "os": "macos", "arch": "x86_64"},
}

# Платформенные отступления от закреплённых апстримом версий. Только там, где готового колеса НЕТ вовсе:
# без отступления Hermes на такой машине не ставится совсем (собирать из исходников на чистом Mac нечем).
PLATFORM_OVERRIDES = {
    "darwin-x64": {
        "cryptography": {
            "spec": "cryptography>=46.0.7,<49",
            "reason": "апстрим закрепил cryptography==50.0.2, а колёса под macOS x86_64 перестали выпускать с 49.0.0; "
                      "48.x — последняя линейка с готовым universal2-колесом (то же отступление уже принято для Nomad "
                      "в scripts/macos/nomad.sh). Исправления 49.x/50.x на Intel-Mac недоступны.",
        },
    },
}

PYPI_JSON = "https://pypi.org/pypi/{name}/{version}/json"
USER_AGENT = "hamidun-setup-bundle-builder"
MANIFEST_NAME = "bundle-manifest.json"
INDEX_NAME = "bundle.index"
SUMS_NAME = "SHA256SUMS"
OWNED_ENTRIES = ("source", "skills", "requirements", "wheelhouse", "python", MANIFEST_NAME, INDEX_NAME, SUMS_NAME)


class BuildError(Exception):
    """Сборка остановлена: причина — в тексте, без трассировки."""


def log(msg: str) -> None:
    print(msg, flush=True)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def tree_sha256(entries: dict[str, str]) -> str:
    """SHA-256 дерева: строки «относительный/путь:sha256», сортировка по кодам символов, «\\n» после каждой.

    Тот же рецепт, что Get-HmTreeSha256 (scripts/windows/_verify.ps1) и hm_tree_sha256 (scripts/macos/_lib.sh):
    установщик пересчитывает хеш дерева навыка на машине ученика и обязан получить то же число.
    """
    lines = sorted("%s:%s" % (rel, digest) for rel, digest in entries.items())
    return sha256_bytes(("\n".join(lines) + "\n").encode("utf-8"))


def norm_name(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


# ----------------------------------------------------------------------------------------------------------------------
# Сеть
# ----------------------------------------------------------------------------------------------------------------------
def http_get(url: str, *, timeout: int = 120, retries: int = 4) -> bytes:
    last: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as e:
            if e.code in (400, 401, 403, 404, 410):
                raise BuildError("HTTP %s: %s" % (e.code, url)) from e
            last = e
        except (urllib.error.URLError, OSError, TimeoutError) as e:
            last = e
        if attempt < retries:
            time.sleep(2 * attempt)
    raise BuildError("не удалось скачать %s (%s)" % (url, last))


def download_cached(urls: tuple[str, ...] | list[str], dest: Path, *, expect_sha256: str | None = None,
                    label: str = "") -> Path:
    """Скачать в кэш (по первой сработавшей ссылке); готовый файл с верным SHA-256 не качается повторно."""
    if dest.is_file() and (expect_sha256 is None or sha256_file(dest) == expect_sha256):
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    errors = []
    for url in urls:
        try:
            data = http_get(url, timeout=600)
        except BuildError as e:
            errors.append(str(e))
            continue
        got = sha256_bytes(data)
        if expect_sha256 is not None and got != expect_sha256:
            errors.append("SHA-256 не совпал для %s: ожидалось %s, получено %s" % (url, expect_sha256, got))
            continue
        tmp = dest.with_name(dest.name + ".part-%d" % os.getpid())
        tmp.write_bytes(data)
        os.replace(tmp, dest)
        return dest
    raise BuildError("%s: %s" % (label or dest.name, "; ".join(errors) or "нет ссылок"))


# ----------------------------------------------------------------------------------------------------------------------
# Исходники апстрима
# ----------------------------------------------------------------------------------------------------------------------
class Upstream:
    """Архив тега апстрима, прочитанный в память как данные (ничего не исполняется и не распаковывается на диск)."""

    def __init__(self, archive: Path):
        self.archive = archive
        self.archive_sha256 = sha256_file(archive)
        self.commit = ""
        self.commit_time = 0
        self.files: dict[str, bytes] = {}      # относительный путь -> содержимое (после вырезания STRIP_PREFIXES)
        self.modes: dict[str, int] = {}        # относительный путь -> 0o755 | 0o644
        self.all_digests: dict[str, str] = {}  # ВСЕ обычные файлы архива -> sha256 (для хеша дерева)
        self._read()

    def _read(self) -> None:
        with tarfile.open(self.archive, "r:gz") as tf:
            first = tf.next()
            if first is None:
                raise BuildError("архив исходников пуст: %s" % self.archive)
            # git archive (его отдаёт GitHub) пишет идентификатор коммита в глобальный pax-заголовок «comment».
            self.commit = str(tf.pax_headers.get("comment", "")).strip().lower()
            root = first.name.split("/", 1)[0]
            self.commit_time = int(first.mtime)
            member = first
            while member is not None:
                self._take(tf, member, root)
                member = tf.next()
        if not re.fullmatch(r"[0-9a-f]{40}", self.commit):
            raise BuildError("в архиве нет идентификатора коммита (pax comment) — это не архив тега GitHub: %s" % self.archive)

    def _take(self, tf: tarfile.TarFile, member: tarfile.TarInfo, root: str) -> None:
        name = member.name
        if member.isdir() or member.type in (tarfile.XGLTYPE, tarfile.XHDTYPE):
            return
        if name.startswith("/") or "\\" in name or ".." in name.split("/"):
            raise BuildError("недопустимое имя в архиве исходников: %r" % name)
        if not name.startswith(root + "/"):
            raise BuildError("запись вне корня архива: %r" % name)
        if not member.isfile():
            raise BuildError("в архиве исходников ссылка или особый файл (%r, тип %r) — апстрим так не делает, "
                             "архив не принимаю" % (name, member.type))
        rel = name[len(root) + 1:]
        fobj = tf.extractfile(member)
        data = fobj.read() if fobj is not None else b""
        self.all_digests[rel] = sha256_bytes(data)
        if any(rel.startswith(p) for p in STRIP_PREFIXES):
            return
        self.files[rel] = data
        self.modes[rel] = 0o755 if (member.mode & 0o111) else 0o644

    @property
    def tree_sha256(self) -> str:
        return tree_sha256(self.all_digests)

    def text(self, rel: str) -> str:
        if rel not in self.files:
            raise BuildError("в исходниках апстрима нет файла %s" % rel)
        return self.files[rel].decode("utf-8")


def fetch_upstream(args: argparse.Namespace, cache: Path) -> Upstream:
    if args.source_archive:
        archive = Path(args.source_archive)
        if not archive.is_file():
            raise BuildError("--source-archive: файла нет: %s" % archive)
    else:
        archive = cache / ("hermes-agent-%s.tar.gz" % HERMES_TAG)
        if not archive.is_file():
            url = "https://github.com/%s/archive/refs/tags/%s.tar.gz" % (HERMES_REPO, HERMES_TAG)
            log("Скачиваю исходники %s@%s …" % (HERMES_REPO, HERMES_TAG))
            download_cached([url], archive, label="исходники Hermes")
    log("Читаю архив исходников: %s" % archive)
    up = Upstream(archive)
    log("  коммит %s, файлов в архиве %d, после вырезания %s — %d" %
        (up.commit, len(up.all_digests), ", ".join(STRIP_PREFIXES), len(up.files)))
    pins = "HERMES_COMMIT_PREFIX = %r\nHERMES_TREE_SHA256 = %r" % (up.commit[:12], up.tree_sha256)
    if args.print_pins:
        log(pins)
    if not up.commit.startswith(HERMES_COMMIT_PREFIX):
        if not args.allow_unpinned:
            raise BuildError("коммит архива %s не совпал с закреплённым %s… — тег %s передвинут или скачано не то. "
                             "Если версия поднимается осознанно, обнови закрепления:\n%s"
                             % (up.commit, HERMES_COMMIT_PREFIX, HERMES_TAG, pins))
        log("  [warn] коммит не совпал с закреплённым (--allow-unpinned): %s" % up.commit)
    if HERMES_TREE_SHA256 != up.tree_sha256:
        if not args.allow_unpinned:
            raise BuildError("SHA-256 дерева исходников не совпал с закреплённым.\n  ожидалось: %s\n  получено:  %s\n"
                             "Если версия поднимается осознанно, обнови закрепления:\n%s"
                             % (HERMES_TREE_SHA256, up.tree_sha256, pins))
        log("  [warn] хеш дерева не совпал с закреплённым (--allow-unpinned): %s" % up.tree_sha256)
    return up


def config_version(up: Upstream) -> int:
    """Версия схемы config.yaml этой версии Hermes: её ставит установщик в посеянный конфиг, чтобы Hermes
    не прогонял по свежему файлу миграции прошлых схем."""
    m = re.search(r"^_config_version:\s*(\d+)\s*$", up.text("cli-config.yaml.example"), re.M)
    if not m:
        raise BuildError("в cli-config.yaml.example апстрима нет _config_version")
    return int(m.group(1))


def install_stamp(up: Upstream) -> bytes:
    """install-stamp.json по схеме апстрима (scripts/write_install_stamp.py, schemaVersion 2).

    Дерево без .git апстрим считает «запечатанным»: версию берёт из baseVersion, а `hermes update` отказывается
    и называет хозяина из distribution. builtAt — время коммита, а не сборки: иначе бандл не воспроизводится.
    """
    stamp = {
        "schemaVersion": 2,
        "commit": up.commit,
        "commitDate": up.commit_time,
        "branch": None,
        "builtAt": time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime(up.commit_time)),
        "dirty": False,
        "source": "build",
        "distribution": STEWARD,
        "updateMechanism": "external",
        "baseVersion": HERMES_VERSION,
        "displayVersion": HERMES_VERSION,
        "distance": 0,
        "payload": "bootstrap",
        "tag": None,
    }
    return (json.dumps(stamp, indent=2) + "\n").encode("utf-8")


def write_source_archive(up: Upstream, dest: Path) -> dict:
    """Детерминированный tar.gz дерева исходников: корень hermes-agent/, записи по алфавиту, время коммита,
    владелец 0/0 без имён, режимы 0755/0644."""
    root = "hermes-agent"
    files = dict(up.files)
    modes = dict(up.modes)
    files["install-stamp.json"] = install_stamp(up)
    modes["install-stamp.json"] = 0o644
    dirs = set()
    for rel in files:
        parts = rel.split("/")[:-1]
        for i in range(1, len(parts) + 1):
            dirs.add("/".join(parts[:i]))
    entries = [(d + "/", None) for d in dirs] + [(rel, rel) for rel in files]
    entries.sort(key=lambda e: e[0])
    dest.parent.mkdir(parents=True, exist_ok=True)
    with open(dest, "wb") as raw:
        with gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0, compresslevel=9) as gz:
            with tarfile.open(fileobj=gz, mode="w", format=tarfile.PAX_FORMAT) as tf:
                def add(name: str, *, is_dir: bool, mode: int, data: bytes = b"") -> None:
                    ti = tarfile.TarInfo(name)
                    ti.type = tarfile.DIRTYPE if is_dir else tarfile.REGTYPE
                    ti.mode = mode
                    ti.mtime = up.commit_time
                    ti.uid = ti.gid = 0
                    ti.uname = ti.gname = ""
                    ti.size = 0 if is_dir else len(data)
                    tf.addfile(ti, None if is_dir else io.BytesIO(data))

                add(root, is_dir=True, mode=0o755)
                for name, rel in entries:
                    if rel is None:
                        add(root + "/" + name.rstrip("/"), is_dir=True, mode=0o755)
                    else:
                        add(root + "/" + rel, is_dir=False, mode=modes[rel], data=files[rel])
    return {
        "archive": dest.name,
        "root": root,
        "files": len(files),
        "bytesUnpacked": sum(len(v) for v in files.values()),
        "treeSha256": tree_sha256({rel: sha256_bytes(data) for rel, data in files.items()}),
    }


# ----------------------------------------------------------------------------------------------------------------------
# Навыки
# ----------------------------------------------------------------------------------------------------------------------
def frontmatter(text: str) -> dict:
    """Имя, описание и платформы из YAML-шапки SKILL.md — ровно столько, сколько нужно оглавлению
    (полный YAML здесь не нужен, а PyYAML на машине сборки может и не быть)."""
    text = text.lstrip("\ufeff")
    out: dict = {}
    if not text.startswith("---"):
        return out
    end = re.search(r"\r?\n---\s*(\r?\n|$)", text[3:])
    if not end:
        return out
    block = text[3:3 + end.start()]
    for key in ("name", "description"):
        m = re.search(r"^%s:\s*(.+?)\s*$" % key, block, re.M)
        if m:
            out[key] = m.group(1).strip().strip("\"'")
    m = re.search(r"^platforms:\s*\[(.*?)\]\s*$", block, re.M)
    if m:
        out["platforms"] = [p.strip().strip("\"'") for p in m.group(1).split(",") if p.strip()]
    else:
        m = re.search(r"^platforms:\s*\r?\n((?:[ \t]+-[ \t]*.+\r?\n?)+)", block, re.M)
        if m:
            out["platforms"] = [ln.split("-", 1)[1].strip().strip("\"'") for ln in m.group(1).splitlines() if "-" in ln]
    return out


def collect_skills(up: Upstream) -> tuple[list[dict], dict[str, bytes], list[str], list[str]]:
    """Tier A (всё из skills/) и Tier B (перечисленное из optional-skills/) → (оглавление, файлы, файлы категорий,
    исполняемые файлы).

    Исполняемые — файлы навыков, у которых в архиве апстрима стоит бит запуска (скрипты в scripts/). Список едет в
    манифест (skills.executables) и в bundle.index (строки exec): zip-архив докачки и копирование под Windows бит
    запуска не несут, поэтому упаковщик (tools/push-component.py) и hermes.sh выставляют его по этому списку.

    Раскладка в бандле повторяет раскладку апстрима в $HERMES_HOME/skills: skills/<категория>/<навык>/…
    Файлы навыка едут байт в байт: апстрим сам сверяет каталог навыка с хешем встроенного оригинала и только
    при полном совпадении считает его нетронутым (tools/skills_sync.py).
    """
    out_files: dict[str, bytes] = {}
    items: list[dict] = []
    seen_names: dict[str, str] = {}
    executables: list[str] = []

    def add_skill(origin_root: str, rel_dir: str, tier: str) -> None:
        src = "%s/%s" % (origin_root, rel_dir)
        prefix = src + "/"
        members = {rel[len(prefix):]: data for rel, data in up.files.items() if rel.startswith(prefix)}
        if "SKILL.md" not in members:
            raise BuildError("навык %s: в апстриме нет %sSKILL.md" % (rel_dir, prefix))
        meta = frontmatter(members["SKILL.md"].decode("utf-8", "replace"))
        name = meta.get("name") or rel_dir.rsplit("/", 1)[-1]
        if name in seen_names:
            raise BuildError("два навыка с одним именем %r: %s и %s" % (name, seen_names[name], src))
        seen_names[name] = src
        for sub, data in members.items():
            out_files["%s/%s" % (rel_dir, sub)] = data
            if up.modes.get(prefix + sub) == 0o755:
                executables.append("skills/%s/%s" % (rel_dir, sub))
        items.append({
            "name": name,
            "tier": tier,
            "path": rel_dir,
            "origin": src,
            "files": len(members),
            "bytes": sum(len(d) for d in members.values()),
            "sha256": tree_sha256({sub: sha256_bytes(d) for sub, d in members.items()}),
            "platforms": meta.get("platforms") or [],
            "description": meta.get("description", ""),
        })

    tier_a = sorted(rel[len("skills/"):-len("/SKILL.md")] for rel in up.files
                    if rel.startswith("skills/") and rel.endswith("/SKILL.md"))
    if len(tier_a) != TIER_A_EXPECTED:
        raise BuildError("в skills/ апстрима %d навыков, а закреплено %d — состав Tier A изменился; проверь список "
                         "и поправь TIER_A_EXPECTED осознанно" % (len(tier_a), TIER_A_EXPECTED))
    for rel_dir in tier_a:
        add_skill("skills", rel_dir, "A")
    if len(set(TIER_B)) != len(TIER_B):
        raise BuildError("в TIER_B повторяется путь")
    for rel_dir in TIER_B:
        if any(it["path"] == rel_dir for it in items):
            raise BuildError("путь Tier B %s совпал с навыком Tier A" % rel_dir)
        add_skill("optional-skills", rel_dir, "B")

    # Описания категорий (DESCRIPTION.md): встроенные — из skills/, для категорий только из Tier B — из optional-skills/.
    category_files: list[str] = []
    categories = sorted({it["path"].split("/", 1)[0] for it in items})
    for cat in categories:
        for origin_root in ("skills", "optional-skills"):
            rel = "%s/%s/DESCRIPTION.md" % (origin_root, cat)
            if rel in up.files:
                out_files["%s/DESCRIPTION.md" % cat] = up.files[rel]
                category_files.append("%s/DESCRIPTION.md" % cat)
                break
    items.sort(key=lambda it: it["path"])
    return items, out_files, category_files, sorted(executables)


# ----------------------------------------------------------------------------------------------------------------------
# Зависимости: uv решает, что ставить; колёса качаем сами и сверяем с хешами из uv.lock
# ----------------------------------------------------------------------------------------------------------------------
def find_uv(args: argparse.Namespace, repo_root: Path) -> str:
    cands = [args.uv, os.environ.get("UV"), shutil.which("uv"),
             str(repo_root / "vendor" / "apps" / "uv" / ("uv.exe" if os.name == "nt" else "uv"))]
    for c in cands:
        if c and Path(c).is_file():
            return str(c)
    raise BuildError("uv не найден (ни --uv, ни переменная UV, ни PATH, ни vendor/apps/uv) — он нужен, чтобы прочитать "
                     "uv.lock апстрима и выбрать версии под каждую платформу")


def run_uv(uv: str, argv: list[str], *, cache: Path, cwd: Path | None = None) -> str:
    env = dict(os.environ)
    env["UV_CACHE_DIR"] = str(cache / "uv")
    env["UV_NO_PROGRESS"] = "1"
    env.pop("UV_PYTHON", None)
    proc = subprocess.run([uv] + argv, cwd=str(cwd) if cwd else None, env=env, capture_output=True, text=True,
                          encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        tail = "\n".join((proc.stderr or proc.stdout or "").strip().splitlines()[-25:])
        raise BuildError("uv %s завершился с кодом %d:\n%s" % (" ".join(argv[:3]), proc.returncode, tail))
    return proc.stdout


def parse_export(text: str) -> dict[str, dict]:
    """Вывод `uv export`: имя -> {version, hashes, block (исходные строки записи)}."""
    out: dict[str, dict] = {}
    cur: dict | None = None
    for line in text.splitlines():
        if not line or line.startswith("#"):
            continue
        if not line[0].isspace():
            m = re.match(r"^([A-Za-z0-9][A-Za-z0-9._-]*)==([^\s;\\]+)", line)
            if m:
                cur = {"version": m.group(2), "hashes": set(), "raw": m.group(1)}
                out[norm_name(m.group(1))] = cur
            else:
                cur = None   # запись без «==» (прямая ссылка под чужую платформу) — хешей у неё нет
            continue
        if cur is not None:
            cur["hashes"].update(re.findall(r"--hash=sha256:([0-9a-f]{64})", line))
    return out


def apply_overrides(export_text: str, overrides: dict) -> str:
    """Заменить запись пакета на платформенную спецификацию (вместе с её строками --hash)."""
    if not overrides:
        return export_text
    lines = export_text.splitlines()
    out: list[str] = []
    skip = False
    done = set()
    for line in lines:
        if line and not line[0].isspace() and not line.startswith("#"):
            skip = False
            m = re.match(r"^([A-Za-z0-9][A-Za-z0-9._-]*)==", line)
            key = norm_name(m.group(1)) if m else ""
            if key in overrides:
                marker = line.split(";", 1)[1].rstrip("\\ ").strip() if ";" in line else ""
                out.append(overrides[key]["spec"] + ((" ; " + marker) if marker else ""))
                done.add(key)
                skip = True
                continue
        elif skip:
            continue
        out.append(line)
    missing = set(overrides) - done
    if missing:
        raise BuildError("PLATFORM_OVERRIDES называет пакеты, которых нет в uv.lock апстрима: %s" % ", ".join(sorted(missing)))
    return "\n".join(out) + "\n"


def parse_pins(text: str) -> dict[str, str]:
    pins: dict[str, str] = {}
    for line in text.splitlines():
        m = re.match(r"^([A-Za-z0-9][A-Za-z0-9._-]*)==([^\s;\\]+)", line)
        if m:
            pins[norm_name(m.group(1))] = m.group(2)
    return pins


def wheel_rank(filename: str, plat: str) -> tuple | None:
    """Подходит ли колесо под CPython 3.14 этой платформы; чем меньше кортеж, тем лучше. None — не подходит.

    Свой разбор тегов вместо `pip download`: pip вычисляет маркеры зависимостей по машине СБОРКИ (на Windows он
    счёл бы pywin32 обязательным для macOS), а для macOS берёт колесо с САМЫМ НОВЫМ минимумом системы. Здесь
    наоборот — самый старый минимум: бандл обязан встать и на не самой свежей macOS.
    """
    if not filename.endswith(".whl"):
        return None
    parts = filename[:-4].split("-")
    if len(parts) < 5:
        return None
    pytags, abitags, plattags = parts[-3].split("."), parts[-2].split("."), parts[-1].split(".")
    best_py: int | None = None
    for py in pytags:
        for abi in abitags:
            rank = None
            if py == "cp314" and abi == "cp314":
                rank = 0
            elif abi == "abi3" and re.fullmatch(r"cp3\d{1,2}", py) and 2 <= int(py[3:]) <= 14:
                rank = 1
            elif py == "cp314" and abi == "none":
                rank = 2
            elif abi == "none" and (py in ("py3", "py314") or
                                    (re.fullmatch(r"py3\d{1,2}", py) and int(py[3:]) <= 14)):
                rank = 3
            if rank is not None and (best_py is None or rank < best_py):
                best_py = rank
    if best_py is None:
        return None
    best_plat: tuple | None = None
    for pt in plattags:
        cand = None
        if pt == "any":
            cand = (1, 0, 0, 0)
        elif plat == "win32":
            if pt == "win_amd64":
                cand = (0, 0, 0, 0)
        else:
            m = re.fullmatch(r"macosx_(\d+)_(\d+)_([A-Za-z0-9_]+)", pt)
            if m:
                major, minor, arch = int(m.group(1)), int(m.group(2)), m.group(3)
                if plat == "darwin-arm64":
                    if arch == "arm64" and major >= 11:
                        cand = (0, major, minor, 0)
                    elif arch == "universal2":
                        cand = (0, max(major, 11), minor if major >= 11 else 0, 1)
                else:
                    if arch == "x86_64":
                        cand = (0, major, minor, 0)
                    elif arch in ("universal2", "intel", "universal"):
                        cand = (0, major, minor, 1)
        if cand is not None and (best_plat is None or cand < best_plat):
            best_plat = cand
    if best_plat is None:
        return None
    specific, major, minor, arch_rank = best_plat
    return (specific, best_py, major, minor, arch_rank, filename)


def pick_wheel(name: str, version: str, plat: str, cache: Path) -> dict:
    meta_path = cache / "pypi" / ("%s-%s.json" % (name, version))
    if meta_path.is_file():
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
    else:
        raw = http_get(PYPI_JSON.format(name=name, version=version))
        meta = json.loads(raw.decode("utf-8"))
        meta_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = meta_path.with_name(meta_path.name + ".part-%d-%d" % (os.getpid(), hash(plat) & 0xFFFF))
        tmp.write_bytes(raw)
        os.replace(tmp, meta_path)
    best = None
    for f in meta.get("urls", []):
        if f.get("packagetype") != "bdist_wheel":
            continue
        rank = wheel_rank(f.get("filename", ""), plat)
        if rank is None:
            continue
        if best is None or rank < best[0]:
            best = (rank, f)
    if best is None:
        raise BuildError("%s==%s: на PyPI нет готового колеса под %s (cp314). Собирать из исходников на машине ученика "
                         "нельзя — добавь отступление в PLATFORM_OVERRIDES или убери пакет." % (name, version, plat))
    rank, f = best
    return {
        "name": name, "version": version, "filename": f["filename"], "url": f["url"],
        "sha256": f["digests"]["sha256"], "bytes": int(f.get("size") or 0),
        "pure": rank[0] == 1,
        "minMacOS": (rank[2], rank[3]) if plat != "win32" and rank[0] == 0 else None,
        "yanked": bool(f.get("yanked")),
    }


def resolve_platform(uv: str, plat: str, export_text: str, locked: dict, build_requires: list[str],
                     work: Path, cache: Path) -> dict:
    """Точный набор пакетов под платформу: {имя: {version, locked, override}}."""
    overrides = PLATFORM_OVERRIDES.get(plat, {})
    uvp = PLATFORMS[plat]["uv"]
    base_in = work / ("base-%s.in" % plat)
    base_out = work / ("base-%s.txt" % plat)
    base_in.write_text(apply_overrides(export_text, overrides), encoding="utf-8")
    common = ["--python-version", PYTHON_REQUEST, "--python-platform", uvp, "--only-binary", ":all:",
              "--no-header", "--no-annotate", "--quiet"]
    # --no-deps: набор уже полный (это развёрнутый lock апстрима); uv здесь только вычисляет маркеры под платформу.
    run_uv(uv, ["pip", "compile", str(base_in), "--no-deps", "-o", str(base_out)] + common, cache=cache)
    base = parse_pins(base_out.read_text(encoding="utf-8"))
    extra_in = work / ("extra-%s.in" % plat)
    extra_out = work / ("extra-%s.txt" % plat)
    extra_in.write_text("\n".join(list(EXTRA_REQUIREMENTS) + build_requires) + "\n", encoding="utf-8")
    # Дополнения решаются ПОВЕРХ набора апстрима (-c): общие зависимости остаются на его версиях.
    run_uv(uv, ["pip", "compile", str(extra_in), "-c", str(base_out), "-o", str(extra_out)] + common, cache=cache)
    extra = parse_pins(extra_out.read_text(encoding="utf-8"))
    for name, version in extra.items():
        if name in base and base[name] != version:
            raise BuildError("%s: дополнение требует %s==%s, а набор апстрима — %s" % (plat, name, version, base[name]))
    pins: dict[str, dict] = {}
    for name, version in sorted({**base, **extra}.items()):
        in_lock = name in locked and locked[name]["version"] == version
        pins[name] = {"version": version, "locked": in_lock and name not in overrides,
                      "override": overrides[name]["reason"] if name in overrides else ""}
    return pins


def build_wheelhouse(plat: str, pins: dict[str, dict], locked: dict, out: Path, cache: Path, jobs: int) -> dict:
    def one(item: tuple[str, dict]) -> dict:
        name, pin = item
        w = pick_wheel(name, pin["version"], plat, cache)
        if pin["locked"] and w["sha256"] not in locked[name]["hashes"]:
            raise BuildError("%s==%s: SHA-256 колеса %s (%s) нет среди хешей uv.lock апстрима — индекс отдаёт не тот "
                             "файл, что проверял апстрим" % (name, pin["version"], w["filename"], w["sha256"]))
        cached = cache / "wheels" / w["sha256"][:2] / w["filename"]
        download_cached([w["url"]], cached, expect_sha256=w["sha256"], label=w["filename"])
        sub = "any" if w["pure"] else plat
        dest = out / "wheelhouse" / sub / w["filename"]
        dest.parent.mkdir(parents=True, exist_ok=True)
        if not (dest.is_file() and dest.stat().st_size == cached.stat().st_size and sha256_file(dest) == w["sha256"]):
            shutil.copyfile(cached, dest)
        w.update({"dir": "wheelhouse/" + sub, "locked": pin["locked"], "override": pin["override"],
                  "bytes": dest.stat().st_size})
        return w

    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, jobs)) as pool:
        wheels = list(pool.map(one, sorted(pins.items())))
    wheels.sort(key=lambda w: w["name"])
    req_lines = [
        "# Hermes Agent %s (%s@%s) — точный набор зависимостей под %s, CPython %s." %
        (HERMES_VERSION, HERMES_REPO, HERMES_TAG, plat, PYTHON_REQUEST),
        "# Собрано tools/build-hermes-bundle.py из uv.lock апстрима; ставится так:",
        "#   uv pip install --no-index --no-deps --require-hashes --find-links wheelhouse/any --find-links wheelhouse/%s -r <этот файл>" % plat,
    ]
    for w in wheels:
        if w["override"]:
            req_lines.append("# ОТСТУПЛЕНИЕ %s: %s" % (w["name"], w["override"]))
        req_lines.append("%s==%s --hash=sha256:%s" % (w["name"], w["version"], w["sha256"]))
    req_path = out / "requirements" / ("%s.txt" % plat)
    req_path.parent.mkdir(parents=True, exist_ok=True)
    req_path.write_bytes(("\n".join(req_lines) + "\n").encode("utf-8"))
    min_macos = None
    if plat != "win32":
        floors = [w["minMacOS"] for w in wheels if w["minMacOS"]]
        if floors:
            min_macos = "%d.%d" % max(floors)
    yanked = [w["filename"] for w in wheels if w["yanked"]]
    if yanked:
        log("  [warn] %s: в наборе есть отозванные (yanked) на PyPI колёса — их закрепил апстрим: %s" % (plat, ", ".join(yanked)))
    return {
        "requirements": "requirements/%s.txt" % plat,
        "wheelDirs": ["wheelhouse/any", "wheelhouse/%s" % plat],
        "wheels": [{"name": w["name"], "version": w["version"], "file": "%s/%s" % (w["dir"], w["filename"]),
                    "locked": w["locked"]} for w in wheels],
        "wheelCount": len(wheels),
        "wheelBytes": sum(w["bytes"] for w in wheels),
        "minMacOS": min_macos,
        "overrides": {name: {"version": pin["version"], "reason": pin["override"]}
                      for name, pin in pins.items() if pin["override"]},
    }


def fetch_python(plat: str, out: Path, cache: Path) -> dict:
    asset = PYTHON_STANDALONE["assets"][plat]
    release = PYTHON_STANDALONE["release"]
    # «+» в имени файла в адресе пишется как %2B.
    urls = [u.format(release=release, file=asset["file"].replace("+", "%2B")) for u in PYTHON_STANDALONE["urls"]]
    cached = cache / "python" / asset["file"]
    download_cached(urls, cached, expect_sha256=asset["sha256"], label="Python %s (%s)" % (PYTHON_STANDALONE["version"], plat))
    dest = out / "python" / plat / asset["file"]
    dest.parent.mkdir(parents=True, exist_ok=True)
    if not (dest.is_file() and sha256_file(dest) == asset["sha256"]):
        shutil.copyfile(cached, dest)
    return {"archive": "python/%s/%s" % (plat, asset["file"]), "sha256": asset["sha256"], "bytes": dest.stat().st_size,
            "exe": asset["exe"], "version": PYTHON_STANDALONE["version"], "release": release}


# ----------------------------------------------------------------------------------------------------------------------
# Манифест
# ----------------------------------------------------------------------------------------------------------------------
def list_bundle_files(out: Path) -> dict[str, dict]:
    files: dict[str, dict] = {}
    for p in sorted(out.rglob("*")):
        if not p.is_file():
            continue
        rel = p.relative_to(out).as_posix()
        if rel in (MANIFEST_NAME, SUMS_NAME):
            continue
        files[rel] = {"sha256": sha256_file(p), "bytes": p.stat().st_size}
    return files


def dump_manifest(manifest: dict) -> bytes:
    """JSON, в котором раздел files идёт по одной записи на строку — как в vendor/checksums.json: его читают и
    ConvertFrom-Json (hermes.ps1), и grep/sed из bash 3.2 (hermes.sh), которому разбирать вложенный JSON нечем."""
    files = manifest.pop("files")
    head = json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=False)
    manifest["files"] = files
    body = ",\n".join('    %s: { "sha256": "%s", "bytes": %d }' % (json.dumps(rel, ensure_ascii=False), v["sha256"], v["bytes"])
                      for rel, v in sorted(files.items()))
    text = head[:-2] + ',\n  "files": {\n' + body + "\n  }\n}\n"
    json.loads(text)   # самопроверка: то, что записываем, обязано читаться обратно
    return text.encode("utf-8")


def build_index(manifest: dict) -> bytes:
    """Плоское оглавление для bash: «ключ<TAB>значение» и «skill<TAB>tier<TAB>путь<TAB>sha256<TAB>файлов»."""
    rows: list[str] = []

    def kv(key: str, value) -> None:
        rows.append("%s\t%s" % (key, "" if value is None else value))

    h = manifest["hermes"]
    kv("schema", manifest["schema"])
    kv("hermes.version", h["version"])
    kv("hermes.tag", h["tag"])
    kv("hermes.commit", h["commit"])
    kv("hermes.configVersion", h["configVersion"])
    kv("python.request", manifest["python"]["request"])
    src = manifest.get("source")
    if src:
        kv("source.archive", src["archive"])
        kv("source.root", src["root"])
        kv("source.treeSha256", src["treeSha256"])
    for plat, p in sorted(manifest["platforms"].items()):
        kv("platform.%s.complete" % plat, "1" if p["complete"] else "0")
        kv("platform.%s.requirements" % plat, p.get("requirements"))
        kv("platform.%s.wheelDirs" % plat, ":".join(p.get("wheelDirs") or []))
        kv("platform.%s.minMacOS" % plat, p.get("minMacOS"))
        py = p.get("python")
        if py:
            kv("platform.%s.python.archive" % plat, py["archive"])
            kv("platform.%s.python.exe" % plat, py["exe"])
            kv("platform.%s.python.version" % plat, py["version"])
    for it in manifest["skills"]["items"]:
        rows.append("skill\t%s\t%s\t%s\t%d" % (it["tier"], it["path"], it["sha256"], it["files"]))
    for rel in manifest["skills"]["categoryFiles"]:
        rows.append("category\t%s" % rel)
    for rel in manifest["skills"].get("executables", []):
        rows.append("exec\t%s" % rel)
    return ("\n".join(rows) + "\n").encode("utf-8")


def verify_bundle(out: Path) -> int:
    """Перепроверить готовый бандл: каждый файл из манифеста на месте, с тем же размером и SHA-256; лишних файлов нет."""
    mpath = out / MANIFEST_NAME
    if not mpath.is_file():
        raise BuildError("нет %s в %s" % (MANIFEST_NAME, out))
    manifest = json.loads(mpath.read_text(encoding="utf-8"))
    bad = 0
    actual = list_bundle_files(out)
    for rel, want in manifest["files"].items():
        got = actual.get(rel)
        if got is None:
            log("  НЕТ ФАЙЛА: %s" % rel); bad += 1
        elif got["sha256"] != want["sha256"] or got["bytes"] != want["bytes"]:
            log("  НЕ СОВПАЛ: %s" % rel); bad += 1
    for rel in sorted(set(actual) - set(manifest["files"])):
        log("  ЛИШНИЙ ФАЙЛ (нет в манифесте): %s" % rel); bad += 1
    for it in manifest["skills"]["items"]:
        prefix = "skills/%s/" % it["path"]
        tree = {rel[len(prefix):]: v["sha256"] for rel, v in actual.items() if rel.startswith(prefix)}
        if tree_sha256(tree) != it["sha256"]:
            log("  НАВЫК НЕ СОВПАЛ С ОГЛАВЛЕНИЕМ: %s" % it["path"]); bad += 1
    a = sum(1 for it in manifest["skills"]["items"] if it["tier"] == "A")
    b = sum(1 for it in manifest["skills"]["items"] if it["tier"] == "B")
    log("Проверка %s: файлов %d, навыков Tier A %d + Tier B %d, платформ %d, расхождений %d" %
        (out, len(manifest["files"]), a, b, len(manifest["platforms"]), bad))
    return 1 if bad else 0


def update_checksums(path: Path, manifest_file: Path) -> None:
    """Вписать (или обновить) запись bundle-manifest.json в vendor/checksums.json — одной строкой, как остальные.

    Установщик сверяет манифест бандла с этой записью (второй рубеж целостности, как у прочих вшитых артефактов).
    Файл правится ТОЛЬКО по явному флагу --update-checksums.
    """
    digest, size = sha256_file(manifest_file), manifest_file.stat().st_size
    entry = '"%s": { "sha256": "%s", "bytes": %d }' % (MANIFEST_NAME, digest, size)
    text = path.read_text(encoding="utf-8") if path.is_file() else "{\n}\n"
    pat = re.compile(r'^([ \t]*)"%s"\s*:\s*\{[^}]*\}(,?)[ \t]*$' % re.escape(MANIFEST_NAME), re.M)
    if pat.search(text):
        text = pat.sub(lambda m: m.group(1) + entry + m.group(2), text, count=1)
    else:
        close = text.rstrip().rfind("}")
        if close < 0:
            raise BuildError("%s не похож на checksums.json" % path)
        head = text[:close].rstrip()
        sep = "" if head.endswith("{") else ","
        text = head + sep + "\n  " + entry + "\n}\n"
    json.loads(text)
    path.write_text(text, encoding="utf-8", newline="\n")
    log("checksums: %s → %s (%s)" % (MANIFEST_NAME, path, digest))


# ----------------------------------------------------------------------------------------------------------------------
def clean_out(out: Path) -> None:
    """Убрать прежний бандл: только свои известные записи, и только если каталог — наш (есть манифест) или пуст."""
    if not out.exists():
        return
    names = [p.name for p in out.iterdir()]
    if not names:
        return
    foreign = [n for n in names if n not in OWNED_ENTRIES]
    if foreign or MANIFEST_NAME not in names:
        raise BuildError("каталог %s не пуст и не похож на прежний бандл (посторонние записи: %s) — не трогаю. "
                         "Укажи другой --out или убери каталог сам." % (out, ", ".join(foreign[:6]) or "нет манифеста"))
    for n in names:
        p = out / n
        if p.is_dir() and not p.is_symlink():
            shutil.rmtree(p)
        else:
            p.unlink()


def host_platform() -> str:
    if sys.platform == "win32":
        return "win32"
    if sys.platform == "darwin":
        return "darwin-arm64" if _platform.machine().lower() in ("arm64", "aarch64") else "darwin-x64"
    return "win32"


def parse_platforms(value: str | None) -> list[str]:
    if not value:
        return [host_platform()]
    out: list[str] = []
    for part in value.replace(";", ",").split(","):
        part = part.strip()
        if not part:
            continue
        if part == "all":
            return list(PLATFORMS)
        if part not in PLATFORMS:
            raise BuildError("--platform: неизвестная платформа %r (есть: %s, all)" % (part, ", ".join(PLATFORMS)))
        if part not in out:
            out.append(part)
    return out or [host_platform()]


def main(argv: list[str] | None = None) -> int:
    repo_root = Path(__file__).resolve().parent.parent
    ap = argparse.ArgumentParser(description="Собрать офлайн-бандл Hermes Agent %s для Hamidun Setup" % HERMES_VERSION)
    ap.add_argument("--platform", help="win32 | darwin-arm64 | darwin-x64 | all, можно списком через запятую "
                                       "(по умолчанию — платформа этой машины)")
    ap.add_argument("--out", default=str(repo_root / "vendor" / "hermes-bundle"), help="куда собирать (по умолчанию vendor/hermes-bundle)")
    ap.add_argument("--skills-only", action="store_true", help="только навыки и манифест: без исходников, колёс и Python")
    ap.add_argument("--skip-wheels", action="store_true", help="без колёс (исходники, навыки и Python — как обычно)")
    ap.add_argument("--skip-python", action="store_true", help="без архива Python (установщик возьмёт Python 3.14 через uv)")
    ap.add_argument("--source-archive", help="готовый архив тега апстрима вместо скачивания")
    ap.add_argument("--cache-dir", help="кэш загрузок (по умолчанию <temp>/hm-hermes-bundle-cache)")
    ap.add_argument("--uv", help="путь к uv (по умолчанию — из PATH или vendor/apps/uv)")
    ap.add_argument("--jobs", type=int, default=8, help="сколько колёс качать одновременно")
    ap.add_argument("--allow-unpinned", action="store_true", help="не останавливаться, если коммит или хеш дерева не совпали с закреплёнными")
    ap.add_argument("--print-pins", action="store_true", help="напечатать значения закреплений для скачанного архива")
    ap.add_argument("--update-checksums", metavar="CHECKSUMS_JSON", help="вписать SHA-256 манифеста бандла в указанный checksums.json")
    ap.add_argument("--verify", metavar="DIR", help="ничего не собирать: перепроверить готовый бандл по его манифесту")
    args = ap.parse_args(argv)

    try:
        if args.verify:
            return verify_bundle(Path(args.verify))
        plats = parse_platforms(args.platform)
        out = Path(args.out).resolve()
        cache = Path(args.cache_dir).resolve() if args.cache_dir else Path(tempfile.gettempdir()) / "hm-hermes-bundle-cache"
        cache.mkdir(parents=True, exist_ok=True)
        up = fetch_upstream(args, cache)
        clean_out(out)
        out.mkdir(parents=True, exist_ok=True)

        items, skill_files, category_files, executables = collect_skills(up)
        exec_set = set(executables)
        for rel, data in sorted(skill_files.items()):
            dest = out / "skills" / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)
            if os.name != "nt" and ("skills/" + rel) in exec_set:
                os.chmod(dest, 0o755)
        log("Навыки: Tier A %d + Tier B %d = %d (файлов %d, %.1f МБ, исполняемых %d)" % (
            sum(1 for it in items if it["tier"] == "A"), sum(1 for it in items if it["tier"] == "B"), len(items),
            len(skill_files), sum(len(d) for d in skill_files.values()) / 1e6, len(executables)))

        source_info = None
        if not args.skills_only:
            src_name = "hermes-agent-%s-src.tar.gz" % HERMES_VERSION
            log("Собираю архив исходников source/%s …" % src_name)
            source_info = write_source_archive(up, out / "source" / src_name)
            source_info["archive"] = "source/" + src_name

        platforms: dict[str, dict] = {}
        want_wheels = not (args.skills_only or args.skip_wheels)
        want_python = not (args.skills_only or args.skip_python)
        locked: dict = {}
        export_text = ""
        build_requires: list[str] = []
        uv = ""
        work = None
        if want_wheels:
            uv = find_uv(args, repo_root)
            work = Path(tempfile.mkdtemp(prefix="hm-hermes-bundle-"))
            proj = work / "project"
            proj.mkdir()
            (proj / "pyproject.toml").write_bytes(up.files["pyproject.toml"])
            (proj / "uv.lock").write_bytes(up.files["uv.lock"])
            build_requires = list(tomllib.loads(up.text("pyproject.toml")).get("build-system", {}).get("requires", []))
            argv_export = ["export", "--project", str(proj), "--frozen", "--no-dev", "--no-emit-project",
                           "--format", "requirements-txt", "--quiet"]
            for extra in UPSTREAM_EXTRAS:
                argv_export += ["--extra", extra]
            log("Читаю uv.lock апстрима (extras: %s) …" % ", ".join(UPSTREAM_EXTRAS))
            export_text = run_uv(uv, argv_export, cache=cache)
            locked = parse_export(export_text)
            log("  в lock-наборе пакетов: %d; дополнения: %s; сборка: %s" %
                (len(locked), ", ".join(EXTRA_REQUIREMENTS), ", ".join(build_requires)))
        try:
            for plat in plats:
                info: dict = {"uvPlatform": PLATFORMS[plat]["uv"], "complete": False}
                if want_wheels and work is not None:
                    log("[%s] выбираю версии и качаю колёса …" % plat)
                    pins = resolve_platform(uv, plat, export_text, locked, build_requires, work, cache)
                    info.update(build_wheelhouse(plat, pins, locked, out, cache, args.jobs))
                    log("[%s] колёс %d (%.1f МБ)%s%s" % (
                        plat, info["wheelCount"], info["wheelBytes"] / 1e6,
                        ", минимум macOS %s" % info["minMacOS"] if info["minMacOS"] else "",
                        ", отступления: %s" % ", ".join("%s==%s" % (k, v["version"]) for k, v in info["overrides"].items())
                        if info["overrides"] else ""))
                if want_python:
                    info["python"] = fetch_python(plat, out, cache)
                    log("[%s] Python %s (%.1f МБ)" % (plat, info["python"]["version"], info["python"]["bytes"] / 1e6))
                # «Полная» платформа — та, что ставится без сети: исходники + колёса. Python в бандле желателен, но не
                # обязателен: без него установщик попросит Python 3.14 у uv (нужна сеть или уже стоящий 3.14).
                info["complete"] = bool(source_info and want_wheels)
                platforms[plat] = info
        finally:
            if work is not None:
                shutil.rmtree(work, ignore_errors=True)

        manifest = {
            "schema": 1,
            "kind": "hermes-bundle",
            "generator": "tools/build-hermes-bundle.py",
            "hermes": {
                "repo": HERMES_REPO, "tag": HERMES_TAG, "version": HERMES_VERSION,
                "commit": up.commit, "commitDate": up.commit_time,
                "archiveSha256": up.archive_sha256, "treeSha256": up.tree_sha256,
                "configVersion": config_version(up),
                "stripped": list(STRIP_PREFIXES), "steward": STEWARD,
                "extras": list(UPSTREAM_EXTRAS), "extraRequirements": list(EXTRA_REQUIREMENTS),
            },
            "python": {"request": PYTHON_REQUEST, "version": PYTHON_STANDALONE["version"],
                       "release": PYTHON_STANDALONE["release"]},
            "source": source_info,
            "skills": {
                "root": "skills",
                "tierA": sum(1 for it in items if it["tier"] == "A"),
                "tierB": sum(1 for it in items if it["tier"] == "B"),
                "items": items,
                "categoryFiles": category_files,
                "executables": executables,
            },
            "platforms": platforms,
            "index": INDEX_NAME,
            "sums": SUMS_NAME,
        }
        (out / INDEX_NAME).write_bytes(build_index(manifest))
        manifest["files"] = list_bundle_files(out)
        (out / MANIFEST_NAME).write_bytes(dump_manifest(manifest))
        sums = "".join("%s  %s\n" % (v["sha256"], rel) for rel, v in sorted(manifest["files"].items()))
        (out / SUMS_NAME).write_bytes(sums.encode("utf-8"))

        total = sum(v["bytes"] for v in manifest["files"].values())
        log("Готово: %s — файлов %d, %.1f МБ; манифест %s" % (out, len(manifest["files"]), total / 1e6,
                                                           sha256_file(out / MANIFEST_NAME)))
        if args.update_checksums:
            update_checksums(Path(args.update_checksums), out / MANIFEST_NAME)
        return verify_bundle(out)
    except BuildError as e:
        print("ОШИБКА: %s" % e, file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    sys.exit(main())
