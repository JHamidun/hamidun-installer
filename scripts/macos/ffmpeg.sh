#!/usr/bin/env bash
# FFmpeg — macOS: через Homebrew (brew install ffmpeg; при починке уже стоящего — brew reinstall ffmpeg).
# brew ищется ровно там, куда его ставит официальный установщик: /opt/homebrew/bin/brew (Apple Silicon) и
# /usr/local/bin/brew (Intel). Нет Homebrew или brew не справился — понятная ошибка с тем, что делать, и exit 1:
# компонент выбран и не встал, это провал (видно и можно повторить), а не «пропущено» 120 (W1-12).
# Маркера владения ~/.ai-driverpack/owned/ffmpeg здесь нет: FFmpeg из Homebrew удаляет brew uninstall ffmpeg.
# Версию на macOS ведёт Homebrew (на Windows закреплён релиз 9.1 — scripts/windows/ffmpeg.ps1): после установки
# печатается та версия, что встала на самом деле, а версия старше 9.1 называется словами.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; source "$DIR/_lib.sh"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"
DRY="${HM_DRY_RUN:-}"
# HM_REPAIR — «1» (починить всё) или список id через запятую («ffmpeg,gh»): починка одного компонента
# не переставляет соседние.
REPAIR=""
case ",${HM_REPAIR:-}," in *,1,*|*,ffmpeg,*) REPAIR=1 ;; esac

if [ -n "$DRY" ]; then
  echo "  [dry-run] WOULD: поставить FFmpeg через Homebrew (brew install ffmpeg; brew — /opt/homebrew/bin или /usr/local/bin), если ffmpeg ещё нет"
  exit 0
fi

if [ -z "$REPAIR" ] && have ffmpeg; then
  echo "FFmpeg уже установлен ($(command -v ffmpeg)) — пропускаю."
  exit 120
fi

BREW=""
for c in /opt/homebrew/bin/brew /usr/local/bin/brew; do
  if [ -x "$c" ]; then BREW="$c"; break; fi
done
if [ -z "$BREW" ]; then
  echo "ОШИБКА: Homebrew не найден (нет /opt/homebrew/bin/brew и /usr/local/bin/brew) — FFmpeg на macOS ставится через него."
  echo "Что сделать: установи Homebrew по инструкции с https://brew.sh (одна команда в Терминале), затем нажми «Повторить» или выполни brew install ffmpeg."
  exit 1
fi

BREW_CMD="install"
if [ -n "$REPAIR" ] && "$BREW" list --formula ffmpeg >/dev/null 2>&1; then BREW_CMD="reinstall"; fi
echo "Ставлю FFmpeg через Homebrew ($BREW $BREW_CMD ffmpeg) — это может занять несколько минут..."
if ! "$BREW" "$BREW_CMD" ffmpeg; then
  echo "ОШИБКА: Homebrew не смог установить FFmpeg ($BREW $BREW_CMD ffmpeg завершился с ошибкой — подробности выше)."
  echo "Что сделать: выполни в Терминале brew doctor, исправь то, что он покажет, затем нажми «Повторить» или выполни brew install ffmpeg."
  exit 1
fi

BREW_BIN="$(dirname "$BREW")"
if [ ! -x "$BREW_BIN/ffmpeg" ] && ! have ffmpeg; then
  echo "ОШИБКА: brew отчитался об успехе, но ffmpeg не найден ($BREW_BIN/ffmpeg) — установка FFmpeg не подтверждена."
  exit 1
fi
FF_BIN="$BREW_BIN/ffmpeg"
[ -x "$FF_BIN" ] || FF_BIN="$(command -v ffmpeg)"
FF_VER_LINE="$("$FF_BIN" -version 2>/dev/null | head -n 1 || true)"
echo "FFmpeg установлен через Homebrew: $FF_BIN${FF_VER_LINE:+ ($FF_VER_LINE)}"
# Первая строка вывода: «ffmpeg version 9.1 Copyright …». Старше 9.1 — подсказка, а не ошибка.
FF_NUM="$(printf '%s' "$FF_VER_LINE" | sed -n 's/^ffmpeg version \([0-9][0-9]*\)\.\([0-9][0-9]*\).*/\1 \2/p')"
if [ -n "$FF_NUM" ]; then
  FF_MAJ="${FF_NUM% *}"; FF_MIN="${FF_NUM#* }"
  if [ "$FF_MAJ" -lt 9 ] || { [ "$FF_MAJ" -eq 9 ] && [ "$FF_MIN" -lt 1 ]; }; then
    echo "  [warn] Homebrew поставил FFmpeg старше 9.1 — обнови формулы: brew update && brew upgrade ffmpeg"
  fi
fi
exit 0
