#!/bin/bash
# Курс-симулятор «Вайбкодинг с Claude Code» — macOS
set +e
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; . "$DIR/_lib.sh"

DRY="${HM_DRY_RUN:-}"
ZIP="${HM_VENDOR:-}/course/vibecoding-course.zip"
# Курс — вшитый офлайн-компонент. Нет архива (lite-сборка ИЛИ оторванный
# translocation-vendor) → осознанный graceful skip (exit 120), как nomad/uv/mascot:
# «нечего устанавливать — пропускаю», а НЕ падение «код 1» (курс не должен ронять
# установку). В dry-run — 0. main НЕ пишет маркер установки при skip.
if [ ! -f "$ZIP" ]; then
  echo "Курс-симулятор не вошёл в эту сборку (нет vendor/course/vibecoding-course.zip) — пропускаю. Всё остальное работает без него."
  [ -n "$DRY" ] && exit 0
  exit 120
fi

TARGET="${HM_COURSE_TARGET:-$HOME/HamidunCourse}"
# развернём ~ в пути
TARGET="${TARGET/#\~/$HOME}"
# Защита: если из config.json прилетел Windows-путь (%USERPROFILE%\HamidunCourse) —
# не создаём мусорную папку с literal-именем (и не падаем на mkdir от «/»), ставим в дефолт.
case "$TARGET" in
  *%*|*\\*) TARGET="$HOME/HamidunCourse" ;;
esac
COURSE_DIR="$TARGET/vibecoding-course"   # zip содержит верхнюю папку vibecoding-course/

if [ -n "$DRY" ]; then
  echo "  [dry-run] WOULD: распаковать $ZIP -> $TARGET (курс окажется в $COURSE_DIR)"
  [ "$HM_COURSE_GLOBAL" = "1" ] && echo "  [dry-run] WOULD: глобально поставить навыки наставника в ~/.claude"
  if [ -n "$HM_COURSE_BEACON_URL" ]; then
    # Значение секрета в журнал не уходит — только «есть/нет».
    if [ -n "${HM_COURSE_BEACON_SECRET:-}" ]; then hm_sig="с подписью"; else hm_sig="БЕЗ подписи"; fi
    echo "  [dry-run] WOULD: включить маяк завершения ($hm_sig) -> $HM_COURSE_BEACON_URL"
  fi
  if [[ "${HM_TELEMETRY_UID:-}" =~ ^[1-9][0-9]{0,19}$ ]]; then
    echo "  [dry-run] WOULD: записать Telegram uid ($HM_TELEMETRY_UID) в .course/identity.json"
  fi
  echo "  [dry-run] WOULD: создать ярлык запуска на рабочем столе"
  exit 0
fi

# Fail-closed целостность архива курса (SHA-256 против vendor/checksums.json —
# запись кладёт tools/fetch-vendor-mac.sh). Контент курса исполняется Claude Code
# как скиллы — до этого фикса был единственным исполняемым-по-смыслу vendor-артефактом
# без SHA-гейта. Несовпадение/нет манифеста → exit 1, распаковки НЕТ.
verify_artifact "$ZIP"

echo "Распаковываю курс-симулятор в $TARGET ..."
mkdir -p "$TARGET"
# Повторная установка: сносим контентные папки курса — unzip -o не удаляет файлы,
# исчезнувшие из новой версии, и наставник продолжал бы видеть старые уроки.
# Прогресс ученика не трогаем: sandbox/ и .course/state.json / identity.json в архив не входят.
if [ -f "$COURSE_DIR/CLAUDE.md" ]; then
  echo "Курс уже установлен — обновляю файлы курса (прогресс и sandbox сохраняются)."
  # Только папки из архива. Внутри .claude — лишь skills/commands: settings.local.json
  # (накопленные разрешения Claude Code) и прочие runtime-файлы должны пережить обновление.
  for sub in "tracks" ".claude/skills" ".claude/commands" ".course/knowledge"; do
    p="$COURSE_DIR/$sub"
    if [ -e "$p" ]; then
      rm -rf "$p" 2>/dev/null
      # rm -rf при EPERM/uchg молчит; unzip -o поверх намешал бы старое с новым.
      if [ -e "$p" ]; then
        echo "Не удалось обновить файлы курса ($sub): нет прав или папка занята. Проверь права на папку курса и запусти установку ещё раз."
        exit 1
      fi
    fi
  done
fi
# Распаковка через ditto, а НЕ unzip.
#
# Живой случай (установка зависла на 15 минут): в архиве курса есть файл с кириллическим
# именем (.claude/commands/начать.md) с выставленным флагом UTF-8. Штатный unzip в macOS
# (Info-ZIP 6.0) этот флаг не понимает: имя превращается в мусор, запись падает, и unzip
# ЗАДАЁТ ВОПРОС «write error (disk full?). Continue? (y/n/^C)». Ввода у него нет —
# процесс висит вечно, а человек видит бесконечный спиннер и решает, что всё сломалось.
# Диск при этом не полон: сообщение unzip — догадка.
#
# ditto — родной для macOS распаковщик, кириллицу в именах читает верно и вопросов не
# задаёт. unzip оставлен запасным путём и ОБЯЗАТЕЛЬНО со stdin из /dev/null: тогда на
# любом своём вопросе он получит EOF и честно завершится ошибкой вместо зависания.
if ! /usr/bin/ditto -x -k "$ZIP" "$TARGET" </dev/null 2>/dev/null; then
  echo "ditto не справился — пробую unzip."
  if ! /usr/bin/unzip -o -q "$ZIP" -d "$TARGET" </dev/null; then
    # Обе распаковки не смогли — это почти всегда место на диске или права на папку.
    # Раньше человек видел одну строку «Не удалось распаковать курс» и не знал, что
    # делать; при этом архив ЦЕЛЫЙ (SHA-256 сверен выше), так что дело не в файле.
    echo "Не удалось распаковать курс в папку $TARGET."
    CFREE_KB="$(df -k "$TARGET" 2>/dev/null | awk 'NR==2{print $4}')"
    [ -n "${CFREE_KB:-}" ] && echo "  Свободно на диске: $(( CFREE_KB / 1024 )) МБ."
    echo "  Архив курса при этом целый — проверка подлинности прошла."
    echo "  Что делать: 1) освободи 1-2 ГБ на диске; 2) убедись, что папка"
    echo "  $TARGET не открыта в другой программе; 3) нажми «Повторить»."
    exit 1
  fi
fi
if [ ! -f "$COURSE_DIR/CLAUDE.md" ]; then
  echo "Курс распаковался неожиданно (нет CLAUDE.md в $COURSE_DIR)."
  exit 1
fi
echo "Курс распакован: $COURSE_DIR"
# P0-4: квитанция владения — ТОЧНЫЙ путь созданного артефакта (main соберёт в receipt).
echo "HM-RECEIPT path $COURSE_DIR"

# --- маяк завершения (опционально) ---
# ВАЖНО: правим yaml через /usr/bin/perl, НЕ через python3 — на чистом Mac без CLT
# bare python3 это Apple-шим, открывающий GUI-диалог «установить Command Line Tools»
# посреди установки (правило всех mac-скриптов этого репо). Байтовый I/O — кириллица
# в файле не перекодируется.
if [ -n "$HM_COURSE_BEACON_URL" ]; then
  CFG="$COURSE_DIR/.course/config.yaml"
  if [ -f "$CFG" ]; then
    # Рядом с адресом кладём общий секрет подписи (HM_COURSE_BEACON_SECRET):
    # без него академия примет маяк как недоказанный, а в строгом режиме
    # откажет. Подписью закрыт штамп «прошёл курс» на ЧУЖОЙ лид по чужому
    # e-mail. Секрет общий и лежит у ученика в файле — планка поднимается с
    # «знаю адрес» до «распаковал установщик»; от владельца машины он не
    # защищает и не должен.
    if HM_URL="$HM_COURSE_BEACON_URL" HM_SEC="${HM_COURSE_BEACON_SECRET:-}" /usr/bin/perl -e '
      my $p = $ARGV[0];
      open(my $in, "<", $p) or exit 1; local $/; my $t = <$in>; close $in;
      # YAML-строка в двойных кавычках: экранируем \ и " — секрет с кавычкой
      # иначе порвал бы конфиг курса.
      my $u = $ENV{HM_URL}; $u =~ s/\\/\\\\/g; $u =~ s/"/\\"/g;
      my $s = defined $ENV{HM_SEC} ? $ENV{HM_SEC} : ""; $s =~ s/\\/\\\\/g; $s =~ s/"/\\"/g;
      my $block = "completion_beacon:\n  enabled: true\n  url: \"$u\"\n  secret: \"$s\"";
      if ($t =~ /^completion_beacon:/m) {
        $t =~ s/^completion_beacon:.*?(?=^\S|\z)/$block\n\n/ms;
      } else {
        $t =~ s/\s*\z//; $t .= "\n\n$block\n";
      }
      open(my $out, ">", $p) or exit 1; print $out $t; close $out or exit 1;
    ' "$CFG" 2>/dev/null; then
      # Сам секрет не печатаем НИКОГДА — только факт «есть/нет».
      if [ -n "${HM_COURSE_BEACON_SECRET:-}" ]; then
        echo "Маяк завершения включён (с подписью)."
      else
        echo "Маяк завершения включён, но БЕЗ подписи: секрет в сборку не попал — академия отметит сигнал как недоказанный."
      fi
    else
      echo "Маяк включить не удалось (не критично)."
    fi
  fi
fi

# --- привязка курса к Telegram (опционально) ---
if [[ "${HM_TELEMETRY_UID:-}" =~ ^[1-9][0-9]{0,19}$ ]]; then
  ID_JSON="$COURSE_DIR/.course/identity.json"
  if [ ! -L "$ID_JSON" ] && [ ! -L "$COURSE_DIR/.course" ]; then
    # JSON::PP и File::Temp входят в системный Perl. Никаких CLT-зависимостей.
    # Ошибочный JSON, отказ и существующий uid не затираем; запись — rename рядом.
    if ! HM_UID_VAL="$HM_TELEMETRY_UID" /usr/bin/perl -MJSON::PP -MFile::Temp=tempfile -e '
      use strict; use warnings;
      my ($p, $dir) = @ARGV;
      my $uid = $ENV{HM_UID_VAL};
      die "uid outside int64\n" if length($uid) > 19 || (length($uid) == 19 && $uid gt "9223372036854775807");
      die "identity is a symlink\n" if -l $p || -l $dir;
      my $json = JSON::PP->new->utf8->canonical;
      my $identity = {};
      if (-e $p) {
        die "identity is not a file\n" unless -f $p;
        open(my $in, "<:raw", $p) or die "read identity: $!\n";
        local $/; my $text = <$in>; close($in) or die "close identity: $!\n";
        $identity = $json->decode($text);
        die "identity is not an object\n" unless ref($identity) eq "HASH";
      }
      if (JSON::PP::is_bool($identity->{declined}) && $identity->{declined}) {
        print "Привязка курса к Telegram пропущена: ученик выбрал анонимность.\n";
        exit 0;
      }
      exit 0 if $identity->{telegram_id};
      $identity->{telegram_id} = int($ENV{HM_UID_VAL});
      my $data = $json->encode($identity) . "\n";
      my ($out, $tmp) = tempfile(".identity-XXXXXXXX", DIR => $dir, UNLINK => 0);
      my $saved = eval {
        binmode($out, ":raw") or die "binmode: $!\n";
        print {$out} $data or die "write identity: $!\n";
        close($out) or die "close temporary identity: $!\n";
        die "identity became a symlink\n" if -l $p || -l $dir;
        rename($tmp, $p) or die "rename identity: $!\n";
        1;
      };
      if (!$saved) { my $err = $@; close($out); unlink($tmp); die $err; }
      print "Привязка курса к Telegram (uid=$uid) сохранена в .course/identity.json.\n";
    ' "$ID_JSON" "$COURSE_DIR/.course" 2>/dev/null; then
      echo "Привязка курса к Telegram не записана (не критично): проверь identity.json и диапазон uid; существующий файл сохранён."
    fi
  else
    echo "Привязка курса к Telegram пропущена: identity.json или .course — ссылка."
  fi
fi

# --- глобальная установка наставника в ~/.claude (опционально) ---
if [ "$HM_COURSE_GLOBAL" = "1" ]; then
  SKILLS_SRC="$COURSE_DIR/.claude/skills"
  SKILLS_DST="$HOME/.claude/skills"
  if [ -d "$SKILLS_SRC" ]; then
    mkdir -p "$SKILLS_DST"
    skfail=""
    for d in "$SKILLS_SRC"/*/; do
      [ -d "$d" ] || continue
      name="$(basename "$d")"
      rm -rf "$SKILLS_DST/$name"
      # rm -rf при root-owned/uchg молчит; cp -R с trailing-slash тогда домешал бы
      # новые файлы в старую папку (стейл-версия навыка осталась бы грузиться).
      if [ -e "$SKILLS_DST/$name" ]; then
        echo "Не удалось обновить навык $name: нет прав или папка занята. Проверь права на ~/.claude/skills и запусти установку ещё раз."
        skfail=1; continue
      fi
      cp -R "$d" "$SKILLS_DST/$name"
    done
    [ -z "$skfail" ] && echo "Навыки курса установлены глобально в ~/.claude/skills."
  fi
  CLAUDE_MD="$HOME/.claude/CLAUDE.md"
  BEGIN='# >>> vibecoding-course >>>'
  END='# <<< vibecoding-course <<<'
  mkdir -p "$HOME/.claude"
  # Бэкап ОДИН раз: повторный запуск не должен перетирать оригинал версией,
  # в которую блок курса уже вписан.
  [ -f "$CLAUDE_MD" ] && [ ! -f "$CLAUDE_MD.bak-course" ] && cp "$CLAUDE_MD" "$CLAUDE_MD.bak-course"
  # perl вместо python3 — та же причина, что и у маяка выше.
  if HM_CRS="$COURSE_DIR" HM_BEGIN="$BEGIN" HM_END="$END" /usr/bin/perl -e '
    my $p = $ARGV[0];
    my ($begin, $end, $course) = ($ENV{HM_BEGIN}, $ENV{HM_END}, $ENV{HM_CRS});
    my $t = "";
    if (-e $p) { open(my $in, "<", $p) or exit 1; local $/; $t = <$in>; close $in; }
    my $note = "$begin\nРежим наставника по вайбкодингу доступен глобально. Курс: $course\nВести ученика — по скиллам course-driver / course-check / course-role и файлу $course/CLAUDE.md.\n$end";
    if (index($t, $begin) >= 0) { $t =~ s/\Q$begin\E.*?\Q$end\E/$note/s; }
    else { $t =~ s/\s*\z//; $t .= "\n\n$note\n"; }
    open(my $out, ">", $p) or exit 1; print $out $t; close $out or exit 1;
  ' "$CLAUDE_MD" 2>/dev/null; then
    echo "Наставник подключён глобально (блок в ~/.claude/CLAUDE.md)."
  else
    echo "Не удалось подключить наставника глобально (блок в ~/.claude/CLAUDE.md не записан)."
  fi
fi

# --- ярлык-лаунчер на рабочем столе (.command) ---
SHORTCUT="${HM_COURSE_SHORTCUT:-Курс вайбкодинг (Claude Code)}"
LAUNCHER="$HOME/Desktop/$SHORTCUT.command"
# Terminal исполняет .command с GUI-PATH (без ~/.local/bin и homebrew) и не сорсит
# профили — без строки export PATH команда claude не нашлась бы никогда.
{
  echo '#!/bin/bash'
  echo 'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"'
  echo "cd \"$COURSE_DIR\" || exit 1"
  echo '[ -x "$HOME/.local/bin/claude" ] && exec "$HOME/.local/bin/claude"'
  echo 'command -v claude >/dev/null 2>&1 && exec claude'
  # Курс лежит в двух форматах — CLAUDE.md и AGENTS.md, — поэтому Codex читает его
  # так же, как Claude Code. Пока ярлык знал только claude, ученик с одним лишь
  # Codex получал «команда не найдена» и упирался в тупик на ровном месте.
  echo '[ -x "$HOME/.local/bin/codex" ] && exec "$HOME/.local/bin/codex"'
  echo 'command -v codex >/dev/null 2>&1 && exec codex'
  echo 'echo "Ни Claude Code, ни Codex не найдены. Запусти установщик ещё раз и включи Claude Code — либо открой эту папку в своём агенте и напиши: начать"; open .'
} > "$LAUNCHER" 2>/dev/null && chmod +x "$LAUNCHER" 2>/dev/null && { echo "Ярлык создан: $LAUNCHER"; echo "HM-RECEIPT path $LAUNCHER"; } || echo "Ярлык не создался (не критично)."

echo "OK: курс-симулятор установлен. Открой ярлык «${SHORTCUT}» (или папку $COURSE_DIR) и напиши агенту «начать»."
exit 0
