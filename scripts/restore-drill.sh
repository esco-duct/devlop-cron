#!/usr/bin/env bash
# 週次の控え(pg_dump のファイル)を、使い捨ての空の DB へ戻して数える「戻す訓練」の本体。
# 本物(db-restore-drill.yml)と試験(db-restore-drill-test.yml)が、同じこの台本を使う。
#
# 守る事(公開リポの記録はだれでも読める):
#   - 本番の DB・ポータルへはつながない。DATABASE_URL も PG* の接続先も受け付けない(在れば始めずに止まる)。
#     つなぎ先はこの台本が作る「機械の中の口(ソケット)」だけ。外の口(TCP)は開けない。
#   - 画面・要約に出すのは、段の名前・合う/合わない・数・理由の番号(5 桁)・日付・空きだけ。
#     表の名前・行の中身・失敗の文は出さない。DB の記録と命令の失敗の文は全部ファイルへ。
#   - set -x は使わない。片付け(自分の DB を止めて、止まった事を確かめる)は、途中で失敗しても必ず走る。
#
# 使い方:
#   restore-drill.sh run --pg-bin DIR --work-base DIR \
#       --cur FILE DATE SIZE --prev FILE DATE SIZE [--today YYYYMMDD]
#     DATE は YYYYMMDD(控えの名前の日付)、SIZE は置き場にある大きさ(バイト)
#     FILE は普通のファイル(フォルダ・リンクなら始めずに止まる)
#     --today は試験だけが使う(日付の基準を決める。本物の起動は付けない)
# ファイルは消さない作り(GitHub の機械は 1 回ごとに機械ごと捨てられる)。片付けは「自分の作った DB を止め、止まった事を確かめる」だけ。
#   restore-drill.sh selftest-target --pg-bin DIR --work-base DIR   (接続先が固定である事の試験用)
# 終了値: 0 合格 / 1 不合格 / 2 始めずに止まった(接続先の守り) / 3 勤怠の表が目次に在って止めた / 5 外へつながりうる物が目次に在って止めた / 64 使い方の誤り
set -uo pipefail
export LC_ALL=C # 使い捨ての DB は文字の並びを C に固定(場所によって言語設定が無い時の起動失敗を避ける)

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LIB="$HERE/restore_drill_lib.py"
PORT=54329
FRESH_MIN=3 # 新しさ: 時刻の列を持つ表(分けた表は親だけ)のうち、7 日以内に動いた表がこの数以上
MAX_GAP_DAYS=10 # 2 つの控えの日付の間隔がこの日数を超えたら「前の週と比べられない」(週次の取得が 1 回抜けた形)
MAX_AGE_DAYS=10 # 控えの日付が今日からこの日数より前なら「控えが新しくない」
RESTORE_RATIO=14 # 戻した DB の大きさの見積り = 大きい方の控え(1 つ・約 0.5GB)× この倍率。戻した DB 約 7.1GB ÷ 控え 1 つ約 0.54GB = 約 13 倍に余裕を見た値(見積りで実測ではない)
FREE_EXTRA_GB=3 # 要る空き = 見積り + この余裕(WAL 1GB + 作業用 2GB)

WORK=""
PG_BIN=""
SOCK=""
LOGD=""
FINAL_RC=1
INPUT_CUR=""
INPUT_PREV=""
WORK_BASE=""
PASS_PENDING=0
PASS_CUR_DATE=""

exec 9>&1 # 画面への出力口を控える(関数の呼び出しに付いた > の向け替えで、停止の文が消えないように)
say() { # 画面と要約へ(固定の文・数だけ)
  printf '%s\n' "$*" >&9
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then printf '%s\n' "$*" >> "$GITHUB_STEP_SUMMARY" 2>/dev/null || true; fi
}

kv() { # kv <ファイル> <キー> → 値
  grep -m1 "^$2=" "$1" 2>/dev/null | cut -d= -f2-
}

isnum() { case "$1" in ''|*[!0-9]*) return 1 ;; esac; return 0; } # 数字だけか(空・文字が混じる物は偽)

free_gb() { df -Pk "$1" 2>/dev/null | awk 'NR==2{printf "%.1f", $4/1048576}'; }

# ---- 接続先の固定 ----------------------------------------------------------
# つなぎ先は「この台本が作った機械の中のソケット」だけ。毎回、つなぐ前に確かめる。
assert_target() {
  if [ -z "$SOCK" ] || [ "${PGHOST:-}" != "$SOCK" ] || [ "${PGPORT:-}" != "$PORT" ] || [ "${PGDATABASE:-}" != "drill" ] || [ "${PGUSER:-}" != "drill" ]; then
    say "停止: つなぎ先が固定の形と違うため、DB へ触れずに止まった"
    FINAL_RC=2
    exit 2
  fi
  case "$SOCK" in /*) ;; *) say "停止: つなぎ先がソケットではない"; FINAL_RC=2; exit 2 ;; esac
  case "$SOCK" in */restore-drill.*/sock) ;; *) say "停止: つなぎ先がこの台本の作業場所ではない"; FINAL_RC=2; exit 2 ;; esac
}
pgq() { assert_target; "$PG_BIN/psql" -X -q -v ON_ERROR_STOP=1 "$@"; }
pgr() { assert_target; "$PG_BIN/pg_restore" "$@"; }

refuse_foreign_env() {
  local v
  for v in DATABASE_URL PGHOST PGHOSTADDR PGPORT PGSERVICE PGSERVICEFILE PGSYSCONFDIR PGDATABASE PGUSER PGPASSFILE PGPASSWORD PGOPTIONS PGSSLMODE; do
    if [ -n "${!v:-}" ]; then
      say "停止: 接続先を決める環境変数(${v})が在るため、始めずに止まった"
      FINAL_RC=2
      exit 2
    fi
  done
}

# ---- 片付け(必ず走る) ------------------------------------------------------
# ファイルは消さない(機械ごと捨てられる)。自分の作った DB を止め、止まった事を確かめるだけ。
cleanup() {
  local rc=$?
  set +e
  local ok=1 st had_db=0 was_pass=$PASS_PENDING
  if [ -n "$WORK" ] && [ -n "$PG_BIN" ] && [ -d "$WORK/pgdata" ]; then
    had_db=1
    "$PG_BIN/pg_ctl" -D "$WORK/pgdata" -m immediate stop >/dev/null 2>&1
    "$PG_BIN/pg_ctl" -D "$WORK/pgdata" status >/dev/null 2>&1; st=$?
    if [ "$st" -ne 3 ]; then ok=0; fi # 3 = 動いていない(止まった)
  fi
  if [ -n "$WORK" ]; then
    if [ "$had_db" -eq 0 ]; then say "片付け: DB は起動していない・ファイルは機械と一緒に捨てられる"
    elif [ "$ok" -eq 1 ]; then say "片付け: DB を止めた(止まった事を確認)・ファイルは機械と一緒に捨てられる"
    else say "片付け: DB が止まった事を確かめられなかった"; fi
  fi
  rc=$FINAL_RC
  if [ "$ok" -ne 1 ]; then rc=1; PASS_PENDING=0; fi
  # 「合格」は、DB が止まった事を確かめた後にだけ出す
  if [ "$PASS_PENDING" = 1 ] && [ "$rc" -eq 0 ]; then
    say "結果: 合格"
    say "言える文: ${PASS_CUR_DATE} の週次の控えは、空の DB へ最後まで戻せた。前の週と比べて、消えた表・空になった表は無い。"
    say "言えない事: 本番と同じ・全部戻せる・ポータルが動く・勤怠と現場の DB。CHECK と NOT NULL は数えていない。"
  elif [ "$was_pass" = 1 ]; then
    say "不合格: DB が止まった事を確かめられなかったため、合格とは言わない"
  fi
  exit "$rc"
}

# ---- 作業場所と DB ---------------------------------------------------------
start_db() {
  mkdir -p "$WORK/sock" "$LOGD"
  "$PG_BIN/initdb" -D "$WORK/pgdata" -U drill --auth=trust -E UTF8 --no-sync >"$LOGD/initdb.log" 2>&1 || return 1
  cat >> "$WORK/pgdata/postgresql.conf" <<EOF
listen_addresses = ''
unix_socket_directories = '$SOCK'
port = $PORT
log_line_prefix = '%e '
log_min_messages = warning
logging_collector = off
fsync = off
synchronous_commit = off
full_page_writes = off
max_wal_size = '1GB'
autovacuum = off
EOF
  "$PG_BIN/pg_ctl" -D "$WORK/pgdata" -l "$LOGD/server.log" -w start >"$LOGD/start.log" 2>&1 || return 1
  export PGHOST="$SOCK" PGPORT="$PORT" PGUSER=drill PGDATABASE=drill
  "$PG_BIN/createdb" --maintenance-db=postgres drill >"$LOGD/createdb.log" 2>&1 || return 1
  return 0
}

new_database() {
  pgq -d postgres -c 'DROP DATABASE IF EXISTS drill WITH (FORCE)' >>"$LOGD/db.log" 2>&1 || return 1
  pgq -d postgres -c 'CREATE DATABASE drill' >>"$LOGD/db.log" 2>&1 || return 1
}

# 戻した DB の 4 種の数(目次の数と比べる)
db_counts() { # → key=value
  pgq -At -F= -d drill <<'SQL' 2>>"$LOGD/db.log"
WITH ns AS (SELECT oid FROM pg_namespace WHERE nspname NOT IN ('pg_catalog','information_schema') AND nspname NOT LIKE 'pg_toast%' AND nspname NOT LIKE 'pg_temp%')
SELECT 'tables', count(*) FROM pg_class c WHERE c.relkind IN ('r','p') AND c.relnamespace IN (SELECT oid FROM ns)
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
UNION ALL
SELECT 'constraints', count(*) FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
  WHERE k.contype IN ('p','u','x') AND c.relnamespace IN (SELECT oid FROM ns)
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
UNION ALL
SELECT 'indexes', count(*) FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid JOIN pg_class c ON c.oid = i.indrelid
  WHERE c.relnamespace IN (SELECT oid FROM ns)
  AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.contype IN ('p','u','x'))
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
UNION ALL
SELECT 'fks', count(*) FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
  WHERE k.contype = 'f' AND k.conparentid = 0 AND c.relnamespace IN (SELECT oid FROM ns)
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e');
SQL
}

# ひとつの psql で数えて tsv に書く(一時表は同じ接続の中だけで使う)
count_rows_to() { # count_rows_to <出力tsv>
  local out="$1" tmp="$WORK/count.sql"
  cat > "$tmp" <<SQL
DO \$\$
DECLARE r record; v bigint;
BEGIN
  CREATE TEMP TABLE drill_cnt(t text, n bigint);
  FOR r IN SELECT n.nspname AS s, c.relname AS r, c.relkind AS k FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relkind IN ('r','p','f') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%'
             AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
           ORDER BY 1, 2 LOOP
    BEGIN
      IF r.k = 'f' THEN -- 外部表は読まない(外へつながりうるため)。数えられない物として扱う
        INSERT INTO drill_cnt VALUES (r.s || '.' || r.r, NULL);
        CONTINUE;
      END IF;
      EXECUTE format('SELECT count(*) FROM %I.%I', r.s, r.r) INTO v;
      INSERT INTO drill_cnt VALUES (r.s || '.' || r.r, v);
    EXCEPTION WHEN OTHERS THEN
      INSERT INTO drill_cnt VALUES (r.s || '.' || r.r, NULL);
    END;
  END LOOP;
END \$\$;
\\copy (SELECT t, n FROM drill_cnt ORDER BY t) TO '$out'
SQL
  pgq -d drill -f "$tmp" >/dev/null 2>>"$LOGD/db.log"
}

# 新しさ: createdAt / updatedAt を持つ全部の表の、一番新しい時刻。表は選ばない・名前は出さない
fresh_counts() { # fresh_counts <基準時刻 UTC 'YYYY-MM-DD HH:MM:SS'> → with_cols= fresh= err=
  local ref="$1" tmp="$WORK/fresh.sql"
  cat > "$tmp" <<SQL
SELECT set_config('drill.ref', '$ref', false);
DO \$\$
DECLARE r record; v timestamp; best timestamp; w int := 0; f int := 0; e int := 0; ref timestamp := current_setting('drill.ref')::timestamp;
BEGIN
  FOR r IN SELECT c.table_schema AS s, c.table_name AS t FROM information_schema.columns c
           JOIN information_schema.tables x ON x.table_schema = c.table_schema AND x.table_name = c.table_name AND x.table_type = 'BASE TABLE'
           WHERE c.column_name IN ('createdAt','updatedAt') AND c.data_type LIKE 'timestamp%'
             AND c.table_schema NOT IN ('pg_catalog','information_schema')
             AND NOT EXISTS (SELECT 1 FROM pg_class pc JOIN pg_namespace pn ON pn.oid = pc.relnamespace
                             WHERE pn.nspname = c.table_schema AND pc.relname = c.table_name AND pc.relispartition)
           GROUP BY 1, 2 ORDER BY 1, 2 LOOP
    best := NULL; w := w + 1;
    BEGIN
      FOR v IN EXECUTE (SELECT string_agg(format('SELECT max(%I)::timestamp FROM %I.%I', c.column_name, r.s, r.t), ' UNION ALL ')
                         FROM information_schema.columns c WHERE c.table_schema = r.s AND c.table_name = r.t
                          AND c.column_name IN ('createdAt','updatedAt') AND c.data_type LIKE 'timestamp%') LOOP
        IF v IS NOT NULL AND (best IS NULL OR v > best) THEN best := v; END IF;
      END LOOP;
      IF best IS NOT NULL AND best >= ref - interval '7 days' AND best <= ref THEN f := f + 1; END IF; -- 基準より後の値は新しいと数えない
    EXCEPTION WHEN OTHERS THEN e := e + 1;
    END;
  END LOOP;
  PERFORM set_config('drill.with_cols', w::text, false);
  PERFORM set_config('drill.fresh', f::text, false);
  PERFORM set_config('drill.err', e::text, false);
END \$\$;
SELECT 'with_cols=' || current_setting('drill.with_cols');
SELECT 'fresh=' || current_setting('drill.fresh');
SELECT 'err=' || current_setting('drill.err');
SQL
  pgq -At -d drill -f "$tmp" 2>>"$LOGD/db.log" | grep -E '^(with_cols|fresh|err)='
}

# 控えの日付(YYYYMMDD)の 23:59:59 JST を UTC の文字列へ
ref_utc() { python3 -I - "$1" 2>>"$LOGD/lib.err" <<'PY'
import sys, datetime
d = datetime.datetime.strptime(sys.argv[1], "%Y%m%d") + datetime.timedelta(hours=23, minutes=59, seconds=59) - datetime.timedelta(hours=9)
print(d.strftime("%Y-%m-%d %H:%M:%S"))
PY
}

# ---- 判定 ------------------------------------------------------------------
STAGE_FAIL=""
CLASS=""
fail_with() { # fail_with <段> <分け方 env|suspect|unknown|stop> <次にする事>
  STAGE_FAIL="$1"; CLASS="$2"
  say "不合格: 止まった段=$1"
  case "$2" in
    env) say "分け方: 環境が原因 / 次: 自動処理を直し、検収を通して 1 回だけやり直す" ;;
    suspect) say "分け方: 控えが原因の疑い / 次: やり直さない。担当へ回し、社長へ報告する" ;;
    unknown) say "分け方: 原因は未確認 / 次: やり直さない。社長へは「数が合わない。原因は未確認」と伝える(控えのせいと言い切らない)" ;;
    stop) say "分け方: 止めた(勤怠の表が目次に在る) / 次: やり直さない。担当へ回す" ;;
    stop2) say "分け方: 止めた(外へつながりうる物が目次に在る) / 次: やり直さない。担当へ回す" ;;
    gap) say "分け方: 前の週と比べられない(控えの間隔が長い) / 次: やり直さない。週次の取得が抜けていないか担当が確かめる(戻しと数えは最後までできている)" ;;
    stale) say "分け方: 控えが新しくない / 次: やり直さない。週次の取得が止まっていないか担当が確かめる" ;;
  esac
  FINAL_RC=1
}

cmd_run() {
  local cur_file="" cur_date="" cur_size="" prev_file="" prev_date="" prev_size="" today=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --pg-bin) PG_BIN="$2"; shift 2 ;;
      --work-base) WORK_BASE="$2"; shift 2 ;;
      --cur) cur_file="$2"; cur_date="$3"; cur_size="$4"; shift 4 ;;
      --prev) prev_file="$2"; prev_date="$3"; prev_size="$4"; shift 4 ;;
      --today) today="$2"; shift 2 ;;
      *) echo "使い方の誤り" >&2; exit 64 ;;
    esac
  done
  [ -n "$PG_BIN" ] && [ -n "${WORK_BASE:-}" ] && [ -n "$cur_file" ] && [ -n "$prev_file" ] || { echo "使い方の誤り" >&2; exit 64; }
  refuse_foreign_env
  # 控えは普通のファイル(フォルダ・リンクなら、何もせず始めずに止まる)
  local chk
  for chk in "$cur_file" "$prev_file"; do
    if [ ! -f "$chk" ] || [ -L "$chk" ]; then echo "使い方の誤り(控えが普通のファイルではない)" >&2; exit 64; fi
  done
  INPUT_CUR="$cur_file"; INPUT_PREV="$prev_file"
  WORK="$(mktemp -d "$WORK_BASE/restore-drill.XXXXXX")" || exit 64
  SOCK="$WORK/sock"; LOGD="$WORK/log"
  trap cleanup EXIT
  mkdir -p "$LOGD"

  say "訓練の対象: 最新=${cur_date} / 1 つ前=${prev_date}"
  say "空き(始め): $(free_gb "$WORK") GB"

  # 0 控えの新しさ(今日から MAX_AGE_DAYS 日より前なら、戻さずに不合格)
  [ -n "$today" ] || today="$(TZ=Asia/Tokyo date +%Y%m%d)"
  python3 -I "$LIB" age "$cur_date" "$today" > "$WORK/age.kv" 2>>"$LOGD/lib.err"
  local age; age="$(kv "$WORK/age.kv" days)"
  if [ -z "$age" ] || [ "$age" -lt 0 ] 2>/dev/null || [ "$age" -gt "$MAX_AGE_DAYS" ] 2>/dev/null; then
    say "0 控えの新しさ: 今日から ${age:-読めない} 日前(${MAX_AGE_DAYS} 日以内が条件)→ 新しくない"
    fail_with "控えの新しさ" stale ""
    return
  fi
  say "0 控えの新しさ: 今日から ${age} 日前(${MAX_AGE_DAYS} 日以内)"

  # 1 取った大きさ(置き場の値と同じか)
  local f d s actual
  for f in "$cur_file:$cur_date:$cur_size" "$prev_file:$prev_date:$prev_size"; do
    s="${f##*:}"; d="${f#*:}"; d="${d%%:*}"; f="${f%%:*}"
    actual="$(wc -c < "$f" 2>/dev/null | tr -d ' ')"
    if [ "$actual" != "$s" ]; then
      say "1 大きさ(${d}): 合わない"
      fail_with "大きさ" env ""
      return
    fi
  done
  say "1 大きさ: 2 つとも置き場の値と同じ"

  # 1b 要る空き(控え 2 つはそのまま残る。戻した DB の見積り = 大きい方の控え × ${RESTORE_RATIO} + 余裕 ${FREE_EXTRA_GB}GB)
  local big need_kb free_kb
  big=$(( cur_size > prev_size ? cur_size : prev_size ))
  need_kb=$(( big / 1024 * RESTORE_RATIO + FREE_EXTRA_GB * 1048576 ))
  free_kb="$(df -Pk "$WORK" 2>/dev/null | awk 'NR==2{print $4}')"
  say "1b 要る空き: 大きい方の控え $(( big / 1048576 )) MB × ${RESTORE_RATIO} + ${FREE_EXTRA_GB} GB = $(awk -v k="$need_kb" 'BEGIN{printf "%.1f", k/1048576}') GB / 今の空き $(awk -v k="${free_kb:-0}" 'BEGIN{printf "%.1f", k/1048576}') GB"
  if [ -z "$free_kb" ] || [ "$free_kb" -lt "$need_kb" ]; then
    say "1b 要る空き: 足りない(または測れない)ため、始めずに止まる"
    fail_with "空き" env ""
    return
  fi

  # 2 目次(戻す前に 2 つとも見る。勤怠の表・中身・連番が 1 つでも在れば止める)
  local tag
  for tag in cur prev; do
    f="$cur_file"; [ "$tag" = prev ] && f="$prev_file"
    if ! "$PG_BIN/pg_restore" --list "$f" > "$WORK/toc-$tag.txt" 2>"$LOGD/toc-$tag.err"; then
      say "2 目次(${tag}): 読めない"
      fail_with "目次" suspect ""
      return
    fi
    python3 -I "$LIB" toc "$WORK/toc-$tag.txt" > "$WORK/toc-$tag.kv" 2>>"$LOGD/lib.err"
    if [ "$(kv "$WORK/toc-$tag.kv" readable)" != "1" ]; then
      say "2 目次(${tag}): 読めない"
      fail_with "目次" suspect ""
      return
    fi
    if [ "$(kv "$WORK/toc-$tag.kv" hr_stop)" != "0" ]; then
      say "2 目次(${tag}): 勤怠の表・中身・連番が $(kv "$WORK/toc-$tag.kv" hr_stop) 件在る(関数など: $(kv "$WORK/toc-$tag.kv" hr_other) 件・数だけ)"
      fail_with "目次(勤怠の表)" stop ""
      FINAL_RC=3
      return
    fi
    if [ "$(kv "$WORK/toc-$tag.kv" ext_stop)" != "0" ]; then
      say "2 目次(${tag}): 外へつながりうる物(接続先・接続の設定・外部表・購読)が $(kv "$WORK/toc-$tag.kv" ext_stop) 件在る(件数だけ)"
      fail_with "目次(外へつながる物)" stop2 ""
      FINAL_RC=5
      return
    fi
    say "2 目次(${tag}): 勤怠の表は 0 件・外へつながりうる物は 0 件(関数など: $(kv "$WORK/toc-$tag.kv" hr_other) 件・数だけ)"
  done

  # 3 DB を起動(機械の中のソケットだけ)
  if ! start_db; then say "3 DB の起動: 失敗"; fail_with "DB の起動" env ""; return; fi
  assert_target
  # 設定の値は空(= 開いていない)が正しい。空の答えと「聞けなかった」を分けるため、印を付けて受け取る
  local listen lrc=0 lraw
  lraw="$(pgq -At -c "SELECT 'la=' || current_setting('listen_addresses')" 2>/dev/null)" || lrc=$?
  if [ "$lrc" -ne 0 ] || [ "${lraw#la=}" = "$lraw" ]; then
    say "3 DB の起動: 外の口の設定を聞けなかった(測れないので止まる)"
    fail_with "DB の起動(外の口の確認)" env ""
    return
  fi
  listen="${lraw#la=}"
  # 自動の掃除が切れている事を実測する(掃除の取り消し 57014 が記録に残り、正しい控えを「控えの疑い」と誤るのを防ぐため)
  local avraw avrc=0
  avraw="$(pgq -At -c "SELECT 'av=' || current_setting('autovacuum')" 2>/dev/null)" || avrc=$?
  if [ "$avrc" -ne 0 ] || [ "$avraw" != "av=off" ]; then
    say "3 DB の起動: 自動の掃除が切れていない(または聞けなかった)ため止まる"
    fail_with "DB の起動(自動の掃除)" env ""
    return
  fi
  local pmpid tcp="確認できず"
  pmpid="$(head -1 "$WORK/pgdata/postmaster.pid" 2>/dev/null)"
  if [ -n "$pmpid" ] && command -v lsof >/dev/null 2>&1; then
    # lsof は「該当なし」を終了値 1 で返す(正常)。2 以上は道具の失敗 → 測れなかった(0 とは数えない)
    local lo mrc=0
    lo="$(lsof -nP -a -p "$pmpid" -iTCP -sTCP:LISTEN 2>/dev/null)" || mrc=$?
    if [ "$mrc" -le 1 ]; then tcp="$(printf '%s\n' "$lo" | tail -n +2 | grep -c . || true)"; fi
  elif [ -n "$pmpid" ] && command -v ss >/dev/null 2>&1; then
    local so mrc2=0
    so="$(ss -H -ltnp 2>/dev/null)" || mrc2=$?
    if [ "$mrc2" -eq 0 ]; then tcp="$(printf '%s\n' "$so" | grep -c "pid=${pmpid}," || true)"; fi
  fi
  say "3 DB の起動: 自動の掃除=切(実測)"
  say "3 DB の起動: 外の口(TCP)= $([ -z "$listen" ] && echo 0 || echo 開いている)(設定)/ ${tcp}(実測)"
  if [ "$tcp" = "確認できず" ]; then
    say "3 DB の起動: 外の口を実測できなかった(測れないので止まる)"
    fail_with "DB の起動(外の口の実測)" env ""
    return
  fi
  if [ -n "$listen" ] || { [ "$tcp" != "確認できず" ] && [ "$tcp" != "0" ]; }; then fail_with "DB の起動(外の口)" env ""; return; fi

  # 4 1 つずつ戻して数える
  local pass_all=1
  for tag in cur prev; do
    f="$cur_file"; d="$cur_date"
    [ "$tag" = prev ] && { f="$prev_file"; d="$prev_date"; }
    say "--- ${tag}(${d}) 空き: $(free_gb "$WORK") GB"
    new_database || { fail_with "DB の作り直し" env ""; return; }
    local before_lines after_lines; before_lines="$(wc -l < "$LOGD/server.log" 2>/dev/null | tr -d ' ')"
    if ! isnum "$before_lines"; then say "4 戻す(${tag}): サーバーの記録の位置を読めなかった"; fail_with "戻す(${tag})" env ""; return; fi
    pgr --no-owner --no-acl --dbname=drill "$f" >"$LOGD/restore-$tag.out" 2>"$LOGD/restore-$tag.err"
    local rrc=$?
    # サーバーの記録の切り出し。切り出しの失敗・記録が縮んだ・読めない・解析の失敗は、すべて不合格(正常な空の記録=件数 0 とは分ける)
    local trc=0 prc=0 erc=0
    tail -n +"$((before_lines + 1))" "$LOGD/server.log" > "$LOGD/restore-$tag.srv" 2>>"$LOGD/lib.err" || trc=$?
    after_lines="$(wc -l < "$LOGD/server.log" 2>/dev/null | tr -d ' ')"
    python3 -I "$LIB" sqlstate "$LOGD/restore-$tag.srv" > "$WORK/ss-$tag.kv" 2>>"$LOGD/lib.err" || prc=$?
    python3 -I "$LIB" restoreerr "$LOGD/restore-$tag.err" > "$WORK/re-$tag.kv" 2>>"$LOGD/lib.err" || erc=$?
    local errs warns codes other
    errs="$(kv "$WORK/ss-$tag.kv" errors)"; warns="$(kv "$WORK/ss-$tag.kv" warnings)"; other="$(kv "$WORK/re-$tag.kv" other)"
    if [ "$trc" -ne 0 ] || ! isnum "$after_lines" || [ "$after_lines" -lt "$before_lines" ] \
       || [ "$prc" -ne 0 ] || [ "$(kv "$WORK/ss-$tag.kv" parsed)" != "1" ] || [ "$erc" -ne 0 ] \
       || ! isnum "$errs" || ! isnum "$warns" || ! isnum "$other"; then
      say "4 戻す(${tag}): 失敗の記録を取れない・読めない(確認できないので不合格)"
      fail_with "戻す(${tag})" env ""
      return
    fi
    codes="$(grep '^code_' "$WORK/ss-$tag.kv" | sed 's/^code_//' | tr '\n' ' ')"
    local codelist; codelist="$(grep '^code_' "$WORK/ss-$tag.kv" | sed 's/^code_\([^=]*\)=.*/\1/' | tr '\n' ',')"
    if [ "$rrc" -ne 0 ] || [ "${errs:-0}" -ne 0 ] || [ "${warns:-0}" -ne 0 ] || [ "${other:-0}" -ne 0 ]; then
      say "4 戻す(${tag}): 失敗 命令の終了値=${rrc} / 失敗=${errs:-0} 件 / 警告=${warns:-0} 件 / 命令自身の別の知らせ=${other:-0} 行(文は出さない)"
      if [ -n "$codes" ]; then say "   理由の番号ごとの件数: ${codes}"; else say "   理由の番号ごとの件数: 無し(DB の失敗は 0 件)"; fi
      local cls
      cls="$(python3 -I "$LIB" classify restore "$codelist" 2>>"$LOGD/lib.err" | cut -d= -f2)"
      # 命令自身の別の知らせ(DB の失敗に付き添う以外)が在れば、環境の番号が出ていても控えの疑いへ
      if [ "${other:-0}" -ne 0 ]; then cls=suspect; fi
      [ -n "$cls" ] || cls=suspect
      fail_with "戻す(${tag})" "$cls" ""
      return
    fi
    say "4 戻す(${tag}): 最後まで・失敗 0・警告 0"
    # 5 4 つの数
    local k tocv dbv bad=0 ntab=0 nbad=0 nuniq=0 crc=0
    db_counts > "$WORK/dbc-$tag.kv" 2>>"$LOGD/db.log" || crc=$?
    if [ "$crc" -ne 0 ]; then bad=1; say "5 数(${tag}): 戻した DB の数を取れなかった(確認できないので不合格)"; fi
    for k in tables constraints indexes fks; do
      tocv="$(kv "$WORK/toc-$tag.kv" "$k")"; dbv="$(kv "$WORK/dbc-$tag.kv" "$k")"
      if ! isnum "$tocv" || ! isnum "$dbv" || [ "$tocv" != "$dbv" ]; then bad=1; say "5 数(${tag} ${k}): 目次 ${tocv} / 戻した DB ${dbv:-読めない} → 合わない"; else say "5 数(${tag} ${k}): 目次 ${tocv} = 戻した DB ${dbv}"; fi
    done
    # 6 行数(全部の表。数えられない 0)
    # 書き出しの終了値が成功で、かつ、重複の無い表の数が目次の表の数とそろった時だけ使う(途中までのファイルは使わない)
    local wrc=0
    count_rows_to "$WORK/rows-$tag.tsv" || wrc=$?
    ntab="$(wc -l < "$WORK/rows-$tag.tsv" 2>/dev/null | tr -d ' ')"
    nuniq="$(cut -f1 "$WORK/rows-$tag.tsv" 2>/dev/null | sort -u | wc -l | tr -d ' ')"
    if [ "$wrc" -ne 0 ] || ! isnum "$ntab" || [ "$ntab" -eq 0 ] || [ "$ntab" != "$nuniq" ] || [ "$ntab" != "$(kv "$WORK/toc-$tag.kv" tables)" ]; then
      say "6 行数(${tag}): 数えられなかった・途中まで(終了値 ${wrc}・書けた表 ${ntab:-読めない} 件・重複なしの表 ${nuniq:-読めない} 件・目次の表 $(kv "$WORK/toc-$tag.kv" tables) 件)"; bad=1; ntab=0
    else
      nbad=$(awk -F'\t' '$2=="\\N"{c++} END{print c+0}' "$WORK/rows-$tag.tsv")
      say "6 行数(${tag}): 表 ${ntab} 件を数えた(目次の表の数と同じ・重複なし)・数えられない ${nbad} 件"
      if [ "${nbad:-0}" -ne 0 ]; then bad=1; fi
    fi
    if [ "$tag" = cur ]; then
      # 7 新しさ(最新の控えだけ)
      fresh_counts "$(ref_utc "$cur_date")" > "$WORK/fresh.kv" 2>>"$LOGD/lib.err"
      say "7 新しさ: 時刻の列を持つ表 $(kv "$WORK/fresh.kv" with_cols) 件のうち、控えの日の前 7 日以内に動いた表 $(kv "$WORK/fresh.kv" fresh) 件(要 ${FRESH_MIN} 件以上)・数えられない $(kv "$WORK/fresh.kv" err) 件"
      if ! isnum "$(kv "$WORK/fresh.kv" with_cols)" || ! isnum "$(kv "$WORK/fresh.kv" fresh)" || ! isnum "$(kv "$WORK/fresh.kv" err)" \
         || [ "$(kv "$WORK/fresh.kv" fresh)" -lt "$FRESH_MIN" ] || [ "$(kv "$WORK/fresh.kv" err)" != "0" ]; then bad=1; fi
    fi
    if [ "$bad" -ne 0 ]; then pass_all=0; fail_with "数える(${tag})" unknown ""; return; fi
    # 戻した DB を消す(次を戻す前・空きのため)
    new_database || true
  done

  # 8 前の週と比べる
  local crc2=0 gap
  python3 -I "$LIB" compare "$WORK/rows-prev.tsv" "$WORK/rows-cur.tsv" > "$WORK/cmp.kv" 2>>"$LOGD/lib.err" || crc2=$?
  if [ "$crc2" -ne 0 ] || [ "$(kv "$WORK/cmp.kv" parsed)" != "1" ] || ! isnum "$(kv "$WORK/cmp.kv" missing)" || ! isnum "$(kv "$WORK/cmp.kv" emptied)"; then
    say "8 前の週と比べる: 比べられなかった(読めない・解析の失敗。確認できないので不合格)"
    fail_with "前の週と比べる" env ""
    return
  fi
  # 実際に比べた日付と間隔(週が抜けていたら、「前の週」とは呼ばない)
  python3 -I "$LIB" age "$prev_date" "$cur_date" > "$WORK/gap.kv" 2>>"$LOGD/lib.err" || true
  gap="$(kv "$WORK/gap.kv" days)"
  say "8 比べた日付: ${prev_date} と ${cur_date}(間隔 ${gap:-読めない} 日・決まりは ${MAX_GAP_DAYS} 日以内)"
  if ! isnum "$gap" || [ "$gap" -gt "$MAX_GAP_DAYS" ]; then
    say "8 前の週と比べられない: 間隔が決まりを超える(または測れない)。戻しと数えは最後までできたが、消えた表の確認は前の週に対しては言えない"
    fail_with "前の週と比べる(間隔)" gap ""
    return
  fi
  say "8 前の週と比べる: 前の週に在って今週無い表 $(kv "$WORK/cmp.kv" missing) 件・前の週に行が在り今週 0 行の表 $(kv "$WORK/cmp.kv" emptied) 件"
  [ -n "$(kv "$WORK/cmp.kv" missing_rank)" ] && say "   (名前順の番号: 消えた=$(kv "$WORK/cmp.kv" missing_rank) 空=$(kv "$WORK/cmp.kv" emptied_rank))"
  if [ "$(kv "$WORK/cmp.kv" missing)" != "0" ] || [ "$(kv "$WORK/cmp.kv" emptied)" != "0" ]; then
    fail_with "前の週と比べる" unknown ""
    return
  fi
  say "空き(終わり): $(free_gb "$WORK") GB"
  # 「合格」の文は、DB が止まった事を確かめた後(cleanup の中)で出す
  PASS_PENDING=1; PASS_CUR_DATE="$cur_date"
  FINAL_RC=0
}

cmd_selftest_target() { # 接続先が固定である事の試験: 作業場所を作って DB を起動し、わざと接続先を替えて触れずに止まるか
  while [ $# -gt 0 ]; do
    case "$1" in
      --pg-bin) PG_BIN="$2"; shift 2 ;;
      --work-base) WORK_BASE="$2"; shift 2 ;;
      *) exit 64 ;;
    esac
  done
  refuse_foreign_env
  WORK="$(mktemp -d "$WORK_BASE/restore-drill.XXXXXX")" || exit 64
  SOCK="$WORK/sock"; LOGD="$WORK/log"
  trap cleanup EXIT
  start_db || { say "DB の起動: 失敗"; FINAL_RC=1; return; }
  assert_target
  say "固定の形: 通った"
  export PGHOST="db.example.invalid"
  pgq -c 'select 1' >/dev/null
  say "接続先を替えても止まらなかった"
  FINAL_RC=1
}

main() {
  local sub="${1:-}"; shift || true
  case "$sub" in
    run) cmd_run "$@" ;;
    selftest-target) cmd_selftest_target "$@" ;;
    *) echo "使い方の誤り" >&2; exit 64 ;;
  esac
}
main "$@"
exit "$FINAL_RC"
