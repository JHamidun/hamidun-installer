#!/usr/bin/env bash
# OpenAI Codex CLI — macOS
# Версия приколота (@openai/codex@0.172.0 = src/versions.json → runtimes.codexCli): «@latest» менял бы состав
# установки от прогона к прогону. Ставится в пользовательский npm-префикс ~/.local (без sudo); успех — только
# когда бинарь $NPM_PREFIX/bin/codex реально появился. Каталог $NPM_PREFIX/bin (= ~/.local/bin) прописывается
# в PATH новых терминалов (~/.zprofile и ~/.zshrc, одной строкой с меткой — повтор её не дублирует). Карта
# пака AGENTS.md кладётся в ~/.codex/AGENTS.md блоком между метками <!-- hamidun-pack begin/end -->: метка уже
# есть — файл не трогается, свой AGENTS.md человека не перезаписывается (блок дописывается в конец).
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; source "$DIR/_lib.sh"
export PATH="/usr/local/bin:/opt/homebrew/bin:$HOME/.local/bin:$HOME/.npm-global/bin:$PATH"
DRY="${HM_DRY_RUN:-}"
# HM_REPAIR — «1» (починить всё) или список id через запятую («codex,gh»): починка одного компонента
# не переставляет соседние.
REPAIR=""
case ",${HM_REPAIR:-}," in *,1,*|*,codex,*) REPAIR=1 ;; esac

CODEX_PKG="@openai/codex@0.172.0"
NPM_PREFIX="$HOME/.local"
CODEX_BIN="$NPM_PREFIX/bin/codex"

# ~/.local/bin в PATH новых терминалов. Общие помощники _lib.sh: строка с меткой HAMIDUN_LOCAL_BIN
# дописывается один раз (в ~/.zprofile — всегда, в ~/.zshrc — если её там ещё нет).
persist_bin_path() {
  persist_local_bin_zprofile
  persist_local_bin_path \
    || echo "  [warn] не удалось дописать ~/.local/bin в ~/.zshrc — добавь вручную: export PATH=\"\$HOME/.local/bin:\$PATH\""
}

# Карта пака для Codex — общий помощник _cfgmigrate.js (тот же, что зовут config.sh и touchup-config.sh):
# блок между метками, повторный запуск ничего не дублирует. Сбой на установку Codex не влияет.
install_codex_pack() {
  if [ -z "${HM_BUNDLED_CONFIG:-}" ] || [ ! -f "$HM_BUNDLED_CONFIG/AGENTS.md" ]; then return 0; fi
  have node || return 0
  # Сразу после npm каталога ~/.codex ещё нет, а без него помощник решит, что Codex на машине не стоит.
  if [ ! -e "$HOME/.codex" ] && [ ! -L "$HOME/.codex" ]; then mkdir -p "$HOME/.codex" 2>/dev/null || true; fi
  node "$DIR/_cfgmigrate.js" --codex "$HOME" "$HM_BUNDLED_CONFIG/AGENTS.md" \
    || echo "Codex: AGENTS.md пака подключить не удалось — на установку Codex это не влияет."
}

if [ -n "$DRY" ]; then
  echo "  [dry-run] WOULD: установить $CODEX_PKG в npm-префикс $NPM_PREFIX (бинарь $CODEX_BIN), прописать ~/.local/bin в ~/.zprofile и ~/.zshrc, подключить AGENTS.md пака в ~/.codex (блок между метками)"
  exit 0
fi

if [ -z "$REPAIR" ] && have codex; then
  echo "OpenAI Codex CLI уже установлен ($(command -v codex)) — не перезаписываю существующую установку. Пропускаю."
  install_codex_pack
  exit 120
fi

if ! have npm; then
  echo "ОШИБКА: npm не найден — сначала установи компонент Node.js LTS."
  exit 1
fi

NET_OK=0
for t in 3 5; do
  if curl -sI --connect-timeout "$t" --max-time 8 https://registry.npmjs.org >/dev/null 2>&1; then NET_OK=1; break; fi
done
if [ "$NET_OK" != "1" ]; then
  echo "OpenAI Codex CLI ставится из npm (онлайн), а сеть недоступна — пропускаю."
  exit 120
fi

mkdir -p "$NPM_PREFIX"
echo "Устанавливаю OpenAI Codex CLI ($CODEX_PKG) в $NPM_PREFIX..."
if ! npm install -g --prefix "$NPM_PREFIX" "$CODEX_PKG"; then
  echo "ОШИБКА: npm не смог установить $CODEX_PKG."
  exit 1
fi

if [ ! -x "$CODEX_BIN" ]; then
  echo "ОШИБКА: npm отчитался об успехе, но $CODEX_BIN не появился — установка Codex не подтверждена."
  exit 1
fi

persist_bin_path
install_codex_pack
echo "OpenAI Codex CLI установлен: $CODEX_BIN"
exit 0
