#!/usr/bin/env bash
# 戻す訓練の全試験。にせのデータだけ・本番にも Azure にもつながない。
# 出力は 1 群 1 行: group=<名> 項目=<N> ok=<N> NG=<N> (うち変異で期待どおり落ちた=<N>・検出できず=<N>) 終了値=<N>
# 環境変数 PG_BIN(既定は /usr/lib/postgresql/17/bin か brew の 17)。細かい出力は画面へ出さず、群ごとの要約と NG の名前だけ。
# 注意: この台本は画面へ合言葉(zq9xmarker)を出さない。出ていれば leak 群が落ちる。
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
SCRIPT="$REPO/scripts/restore-drill.sh"
PGB="${PG_BIN:-}"
if [ -z "$PGB" ]; then
  for c in /usr/lib/postgresql/17/bin /opt/homebrew/opt/postgresql@17/bin; do [ -x "$c/initdb" ] && PGB="$c" && break; done
fi
[ -x "$PGB/initdb" ] || { echo "PG17 が見つかりません"; exit 64; }
MARK="zq9xmarker"
T="$(mktemp -d "${TMPDIR:-/tmp}/rd-test.XXXXXX")"
SHORT="$(mktemp -d /tmp/rdw.XXXXXX 2>/dev/null || mktemp -d "$T/w.XXXXXX")" # ソケットの道を短くするため
FIX="$T/fix"; OUTD="$T/out"; mkdir -p "$OUTD"
# ファイルは消さない(GitHub の機械は 1 回ごとに機械ごと捨てられる)。試験は会社の Mac では流さない。

bash "$HERE/fixture.sh" "$PGB" "$FIX" >/dev/null 2>&1 || { echo "にせの控えが作れません"; exit 64; }

G_OK=0; G_NG=0; G_MUT_OK=0; G_MUT_MISS=0; RC_ALL=0
gstart() { G_OK=0; G_NG=0; G_MUT_OK=0; G_MUT_MISS=0; }
pass() { G_OK=$((G_OK + 1)); }
fail() { G_NG=$((G_NG + 1)); echo "  NG: $1" >&2; }
chk() { # chk <名> <条件のコマンド...>
  local n="$1"; shift
  if "$@"; then pass; else fail "$n"; fi
}
mutchk() { # mutchk <名> <「検出した」と言える条件のコマンド...>
  local n="$1"; shift
  if "$@"; then G_OK=$((G_OK + 1)); G_MUT_OK=$((G_MUT_OK + 1)); else G_NG=$((G_NG + 1)); G_MUT_MISS=$((G_MUT_MISS + 1)); echo "  検出できず: $n" >&2; fi
}
gend() { # gend <群の名前>
  local rc=0; [ "$G_NG" -ne 0 ] && rc=1
  echo "group=${1} 項目=$((G_OK + G_NG)) ok=${G_OK} NG=${G_NG} (うち変異で期待どおり落ちた=${G_MUT_OK}・検出できず=${G_MUT_MISS}) 終了値=${rc}"
  [ "$rc" -ne 0 ] && RC_ALL=1
  return 0
}

# 1 回流す: drill <台本> <名前> <今週のファイル> <前の週のファイル>  → $OUTD/<名前>.txt と .rc
drill() {
  local sc="$1" nm="$2" cur="$3" prev="$4" in
  in="$(mktemp -d "$T/in.XXXXXX")"
  cp "$FIX/$cur" "$in/c.dump"; cp "$FIX/$prev" "$in/p.dump"
  env -i PATH="$PATH" HOME="$HOME" GITHUB_STEP_SUMMARY="$OUTD/$nm.summary" bash "$sc" run --pg-bin "$PGB" --work-base "$SHORT" \
    --today "${TODAY:-20261229}" --cur "$in/c.dump" 20261227 "$(wc -c < "$in/c.dump" | tr -d ' ')" --prev "$in/p.dump" "${PREV_DATE:-20261220}" "$(wc -c < "$in/p.dump" | tr -d ' ')" > "$OUTD/$nm.txt" 2>&1
  echo $? > "$OUTD/$nm.rc"
  echo "$in" > "$OUTD/$nm.in"
}
rc_of() { cat "$OUTD/$1.rc"; }
has() { grep -q -- "$2" "$OUTD/$1.txt"; }
hasnt() { ! grep -q -- "$2" "$OUTD/$1.txt"; }
order_ok() { # order_ok <名> <先に出る文> <後に出る文>
  local l1 l2
  l1="$(grep -n -- "$2" "$OUTD/$1.txt" | head -1 | cut -d: -f1)"; l2="$(grep -n -- "$3" "$OUTD/$1.txt" | head -1 | cut -d: -f1)"
  [ -n "$l1" ] && [ -n "$l2" ] && [ "$l1" -lt "$l2" ]
}
leftover() { ps -ax -o command | grep -v grep | grep -c "postgres -D $SHORT/"; } # 起動したままの試しの DB の数
# 変異: mutscript <名> <sed 式> [lib の sed 式] → 変異した台本の道を出す(lib も隣へ置く)
mutscript() {
  local d="$T/mut-$1"; mkdir -p "$d"; cp "$SCRIPT" "$d/restore-drill.sh"; cp "$REPO/scripts/restore_drill_lib.py" "$d/"
  if [ -n "${2:-}" ]; then sed -i.bak "$2" "$d/restore-drill.sh"; if cmp -s "$d/restore-drill.sh" "$d/restore-drill.sh.bak"; then echo "変異が効いていない(台本): $1" >&2; fi; fi
  if [ -n "${3:-}" ]; then sed -i.bak "$3" "$d/restore_drill_lib.py"; if cmp -s "$d/restore_drill_lib.py" "$d/restore_drill_lib.py.bak"; then echo "変異が効いていない(lib): $1" >&2; fi; fi
  echo "$d/restore-drill.sh"
}

# ===== lib =====
gstart
r="$(python3 -I "$HERE/test_lib.py" 2>/dev/null | tail -1)"
G_OK="$(echo "$r" | sed -n 's/.*ok=\([0-9]*\).*/\1/p')"; G_NG="$(echo "$r" | sed -n 's/.*NG=\([0-9]*\).*/\1/p')"
G_OK="${G_OK:-0}"; G_NG="${G_NG:-1}"
gend lib

# ===== static =====
gstart
r="$(python3 -I "$HERE/test_static.py" 2>/dev/null | tail -1)"
G_OK="$(echo "$r" | sed -n 's/.*ok=\([0-9]*\).*/\1/p')"; G_NG="$(echo "$r" | sed -n 's/.*NG=\([0-9]*\).*/\1/p')"
G_MUT_OK="$(echo "$r" | sed -n 's/.*mut_caught=\([0-9]*\).*/\1/p')"; G_MUT_MISS="$(echo "$r" | sed -n 's/.*mut_missed=\([0-9]*\).*/\1/p')"
G_OK="${G_OK:-0}"; G_NG="${G_NG:-1}"; G_MUT_OK="${G_MUT_OK:-0}"; G_MUT_MISS="${G_MUT_MISS:-0}"
gend static

# ===== drill(試験 a〜i と、名前・中身が出ない事) =====
gstart
drill "$SCRIPT" a good-cur.dump good-prev.dump
chk "a 合格" test "$(rc_of a)" = 0
chk "a 結果の行" has a "結果: 合格"
chk "a 外の口の設定が空(実測)" has a "外の口の設定(listen_addresses)=空(実測)"
chk "a 言えない事に、行が半分に減っても合格になる事が入る" has a "行が半分に減っても"
chk "a DB を止めた事を確かめてから合格を出す" order_ok a "片付け: DB を止めた" "結果: 合格"
chk "a 4 つの数が合う(2 つ分)" test "$(grep -c '目次 [0-9]* = 戻した DB' "$OUTD/a.txt")" = 8
chk "a 2 つの日付を出す" has a "最新=20261227 / 1 つ前=20261220"
chk "a 空きを始めと終わりに出す" has a "空き(始め)"
chk "a 空きを終わりに出す" has a "空き(終わり)"
chk "a 要る空きの式を出す" has a "要る空き: 大きい方の控え"
chk "a 控えの新しさを出す" has a "0 控えの新しさ: 今日から 2 日前"
chk "a 起動したままの DB が無い" test "$(leftover)" = 0
chk "a CHECK と NOT NULL を数えていない旨" has a "CHECK と NOT NULL は数えていない"
drill "$SCRIPT" b hr-table.dump good-prev.dump
chk "b 勤怠の表で止まる(終了値 3)" test "$(rc_of b)" = 3
chk "b 戻す前に止まる" hasnt b "4 戻す"
chk "b 数だけ出す" has b "勤怠の表・中身・連番が 5 件在る"
drill "$SCRIPT" c hr-func.dump good-prev.dump
chk "c 関数だけなら止まらない(合格)" test "$(rc_of c)" = 0
chk "c 件数だけ出す" has c "関数など: 1 件"
drill "$SCRIPT" d truncated.dump good-prev.dump
chk "d 不合格" test "$(rc_of d)" = 1
chk "d 確認できない(目次が読めない)と出る" has d "結果: 確認できない(途中で止まった・測れない)"
chk "d 原因は決めつけない" hasnt d "控えが原因"
drill "$SCRIPT" e1 missing-table.dump good-prev.dump
chk "e1 消えた表で不合格" test "$(rc_of e1)" = 1
chk "e1 不合格と出る" has e1 "結果: 不合格(戻せなかった・数が合わない)"
chk "e1 名前順の番号だけ" has e1 "名前順の番号: 消えた="
drill "$SCRIPT" e2 emptied-table.dump good-prev.dump
chk "e2 0 行になった表で不合格" test "$(rc_of e2)" = 1
chk "e2 不合格と出る" has e2 "結果: 不合格(戻せなかった・数が合わない)"
drill "$SCRIPT" f fdw.dump good-prev.dump
chk "f 外へつながりうる物(外部表・接続先)で戻す前に止まる(終了値 5)" test "$(rc_of f)" = 5
chk "f 戻す前に止まる" hasnt f "4 戻す"
chk "f 件数だけ出す" has f "外へつながりうる物(接続先・接続の設定・外部表・購読)が 2 件在る"
chk "f 合格とは言わない" hasnt f "結果: 合格"
chk "f DB を起動していない回は「DB は起動していない」と出る" has f "片付け: DB は起動していない"
chk "f 起動していないのに「止めた」とは言わない" hasnt f "片付け: DB を止めた"
chk "f 数えられない物は 0 と扱わない(外部表は読まず NULL にする作り)" grep -q "IF r.k = 'f' THEN" "$SCRIPT"
TODAY=20270110 drill "$SCRIPT" st2 good-cur.dump good-prev.dump
chk "新しさ: 14 日前の控えは戻さず不合格" test "$(rc_of st2)" = 1
chk "新しさ: 控えが新しくない" has st2 "止まった段=控えの新しさ"
chk "新しさ: 戻す前に止まる" hasnt st2 "4 戻す"
drill "$SCRIPT" fu future-ts.dump good-prev.dump
chk "新しさ: 未来の値は新しいと数えない(不合格)" test "$(rc_of fu)" = 1
chk "新しさ: 未来の値で 0 件" has fu "7 日以内に動いた表 0 件"
drill "$SCRIPT" po partonly.dump good-prev.dump
chk "新しさ: 分けた表は親だけで数える(1 件・不合格)" test "$(rc_of po)" = 1
chk "新しさ: 親だけで 1 件" has po "7 日以内に動いた表 1 件"
drill "$SCRIPT" g old-ts.dump good-prev.dump
chk "g 古い時刻で不合格" test "$(rc_of g)" = 1
chk "g 新しさ 0 件と出す" has g "7 日以内に動いた表 0 件"
chk "g 不合格と出る" has g "結果: 不合格(戻せなかった・数が合わない)"
drill "$SCRIPT" h envonly.dump good-prev.dump
chk "h 不合格と出る(原因は決めつけない)" has h "結果: 不合格(戻せなかった・数が合わない)"
chk "h 環境が原因とは言わない" hasnt h "環境が原因"
chk "h 理由の番号 42704 の件数" has h "42704=1"
drill "$SCRIPT" i mixed.dump good-prev.dump
chk "i 不合格と出る(控えが原因とは言わない)" has i "結果: 不合格(戻せなかった・数が合わない)"
chk "i 控えが原因とは言わない" hasnt i "控えが原因"
chk "i 2 つの番号が出る" bash -c "grep -q '42704=' '$OUTD/i.txt' && grep -q '23503=' '$OUTD/i.txt'"
chk "i やり直さない" has i "やり直さない"
chk "全ケース: 表の名前・行の中身・失敗の文が出ない" bash -c "! grep -l -E 'drill_sample|hr_sample|t_zq9x|violates|duplicate key|DETAIL|ERROR:' '$OUTD'/*.txt '$OUTD'/*.summary 2>/dev/null"
chk "全ケース: 起動したままの DB が無い" test "$(leftover)" = 0
# 控えが普通のファイルでなければ、何もせず始めずに止まる(消さない作りなので、渡した物は残る)
mkdir -p "$T/dirin"; echo keep > "$T/dirin/x"
env -i PATH="$PATH" HOME="$HOME" bash "$SCRIPT" run --pg-bin "$PGB" --work-base "$SHORT" --cur "$T/dirin" 20261227 1 --prev "$T/dirin" 20261220 1 > "$OUTD/dirin.txt" 2>&1; echo $? > "$OUTD/dirin.rc"
chk "フォルダを渡すと始めずに止まる(終了値 64)" test "$(rc_of dirin)" = 64
chk "フォルダの中身が残る" test -f "$T/dirin/x"
ln -s "$FIX/good-cur.dump" "$T/link.dump"
env -i PATH="$PATH" HOME="$HOME" bash "$SCRIPT" run --pg-bin "$PGB" --work-base "$SHORT" --cur "$T/link.dump" 20261227 1 --prev "$FIX/good-prev.dump" 20261220 1 > "$OUTD/lnk.txt" 2>&1; echo $? > "$OUTD/lnk.rc"
chk "リンクを渡すと始めずに止まる(終了値 64)" test "$(rc_of lnk)" = 64
# 空きが足りない時は始めずに止まる(見積りの倍率を極端にした写しで確かめる)
m="$(mutscript space 's#^RESTORE_RATIO=14#RESTORE_RATIO=100000000#')"
drill "$m" sp good-cur.dump good-prev.dump
chk "空きが足りない回も「DB は起動していない」と出る" has sp "片付け: DB は起動していない"
chk "空きが足りないと戻す前に止まる" bash -c "grep -q '足りない' '$OUTD/sp.txt' && ! grep -q '4 戻す' '$OUTD/sp.txt'"
# 変異
m="$(mutscript ext 's#ext_stop)" != "0" \]; then#ext_stop)" = "zz" ]; then#')"
drill "$m" me fdw.dump good-prev.dump
mutchk "外へつながる物の判定を外すと f が落ちる" test "$(rc_of me)" != 5
m="$(mutscript age 's#^MAX_AGE_DAYS=10#MAX_AGE_DAYS=999#')"
TODAY=20270110 drill "$m" ma good-cur.dump good-prev.dump
mutchk "控えの新しさの条件を外すと st2 が落ちる" test "$(rc_of ma)" != 1
m="$(mutscript part 's#pc\.relispartition#false#')"
drill "$m" mp partonly.dump good-prev.dump
mutchk "親だけで数える条件を外すと po が落ちる" test "$(rc_of mp)" != 1
m="$(mutscript fut 's#AND best <= ref#AND true#')"
drill "$m" mu future-ts.dump good-prev.dump
mutchk "未来を除く条件を外すと fu が落ちる" test "$(rc_of mu)" != 1
m="$(mutscript hr 's#hr_stop)" != "0" \]; then#hr_stop)" = "zz" ]; then#')"
drill "$m" mb hr-table.dump good-prev.dump
mutchk "勤怠の判定を外すと b が落ちる" test "$(rc_of mb)" != 3
m="$(mutscript fresh 's#^FRESH_MIN=3#FRESH_MIN=0#')"
drill "$m" mg old-ts.dump good-prev.dump
mutchk "新しさの基準を 0 にすると g が落ちる" test "$(rc_of mg)" = 0
m="$(mutscript cnt "s#k.contype IN (.p.,.u.,.x.) AND c.relnamespace#k.contype IN ('p') AND c.relnamespace#")"
drill "$m" mc good-cur.dump good-prev.dump
mutchk "制約の数え方を変えると a が落ちる" test "$(rc_of mc)" != 0

# --- 「失敗・確認できない・空」が合格に化けない事(作り物の故障を入れる。fault = 故障を入れた写し) ---
# 行数の書き出しが途中で止まる(終了値は成功のまま・ファイルは途中まで)
m="$(mutscript rp 's#pgq -d drill -f "$tmp" >/dev/null 2>>"$LOGD/db.log"#pgq -d drill -f "$tmp" >/dev/null 2>>"$LOGD/db.log"; head -n 1 "$out" > "$out.p"; cat "$out.p" > "$out"#')"
drill "$m" rp good-cur.dump good-prev.dump
chk "途中までの行数ファイルは使わず不合格" test "$(rc_of rp)" = 1
chk "途中までと出る" has rp "数えられなかった・途中まで"
chk "途中までなら合格とは言わない" hasnt rp "結果: 合格"
m="$(mutscript rp2 's#pgq -d drill -f "$tmp" >/dev/null 2>>"$LOGD/db.log"#pgq -d drill -f "$tmp" >/dev/null 2>>"$LOGD/db.log"; return 1#')"
drill "$m" rp2 good-cur.dump good-prev.dump
chk "書き出しの終了値が失敗なら、中身が全部在っても不合格" test "$(rc_of rp2)" = 1
chk "終了値の失敗でも「数えられなかった」と出る" has rp2 "数えられなかった・途中まで"
# 直す前の形(目次の表の数との照合を外す)だと、途中までのファイルが通ってしまう事
m="$(mutscript rp3 's#pgq -d drill -f "$tmp" >/dev/null 2>>"$LOGD/db.log"#pgq -d drill -f "$tmp" >/dev/null 2>>"$LOGD/db.log"; head -n 1 "$out" > "$out.p"; cat "$out.p" > "$out"#;s# || \[ "$ntab" != "$(kv "$WORK/toc-$tag.kv" tables)" \]##')"
drill "$m" rp3 good-cur.dump good-prev.dump
mutchk "表の数の照合を外すと、途中までの行数が合格してしまう(検出)" test "$(rc_of rp3)" = 0
# サーバーの記録の切り出しに失敗
m="$(mutscript sx 's#tail -n +"$((before_lines + 1))" "$LOGD/server.log"#false#')"
drill "$m" sx good-cur.dump good-prev.dump
chk "記録の切り出しの失敗は不合格" test "$(rc_of sx)" = 1
chk "切り出しの失敗の文" has sx "失敗の記録を取れない・読めない"
chk "切り出しの失敗なら合格とは言わない" hasnt sx "結果: 合格"
m="$(mutscript sx2 's#tail -n +"$((before_lines + 1))" "$LOGD/server.log"#false#;s# \[ "$trc" -ne 0 \] ||# false ||#')"
drill "$m" sx2 good-cur.dump good-prev.dump
mutchk "切り出しの終了値を見ないと、確認できない物が合格してしまう(検出)" test "$(rc_of sx2)" = 0
# 記録が読めない(解析の失敗)
m="$(mutscript sp 's#sqlstate "$LOGD/restore-$tag.srv"#sqlstate "$LOGD/none.srv"#')"
drill "$m" sq good-cur.dump good-prev.dump
chk "記録が読めない時は不合格" test "$(rc_of sq)" = 1
chk "読めない時の文" has sq "失敗の記録を取れない・読めない"
# 命令自身の出力が読めない
m="$(mutscript re 's#restoreerr "$LOGD/restore-$tag.err"#restoreerr "$LOGD/none.err"#')"
drill "$m" re good-cur.dump good-prev.dump
chk "命令自身の出力が読めない時は不合格" test "$(rc_of re)" = 1
# 自動の掃除が切れている(実測)。切る設定を外すと、始めずに止まる
chk "自動の掃除=切 が実測で出る" has a "3 DB の起動: 自動の掃除=切(実測)"
m="$(mutscript av 's#^autovacuum = off$#autovacuum = on#')"
drill "$m" av good-cur.dump good-prev.dump
mutchk "自動の掃除の設定を外すと止まる(終了値 1)(検出)" test "$(rc_of av)" = 1
mutchk "自動の掃除の設定を外すと、その文が出る(検出)" has av "自動の掃除が切れていない"
# SHOW の失敗(外の口の設定を聞けない)
m="$(mutscript sh "s#current_setting('listen_addresses')#current_setting('no_such_setting_x')#")"
drill "$m" sh good-cur.dump good-prev.dump
chk "外の口の設定を聞けない時は止まる(合格しない)" test "$(rc_of sh)" = 1
chk "聞けなかった文" has sh "外の口の設定を聞けなかった"
chk "聞けなくても後ろへ進まない" hasnt sh "4 戻す"
# 週の抜け(間隔が決めた日数を超える)
PREV_DATE=20261201 drill "$SCRIPT" gp good-cur.dump good-prev.dump
chk "間隔が長いと、戻し・数えの後で不合格(終了値 1)" test "$(rc_of gp)" = 1
chk "実際に比べた日付と間隔が出る" has gp "8 比べた日付: 20261201 と 20261227(間隔 26 日"
chk "確認できないと出る(間隔)" has gp "結果: 確認できない"
chk "前の週と比べられないと出る" has gp "8 前の週と比べられない"
chk "合格とは言わない" hasnt gp "結果: 合格"
chk "戻しと数えは最後までできている" has gp "4 戻す(prev): 最後まで"
chk "通常の週(間隔 7 日)は比べた日付と間隔が出て合格する" has a "8 比べた日付: 20261220 と 20261227(間隔 7 日"
m="$(mutscript gm 's#^MAX_GAP_DAYS=10#MAX_GAP_DAYS=999#')"
PREV_DATE=20261201 drill "$m" gm good-cur.dump good-prev.dump
mutchk "間隔の決まりを外すと、抜けた週が「前の週」として合格してしまう(検出)" test "$(rc_of gm)" = 0

# --- 台本の中の測り・数え・外の命令を 1 つずつ失敗させる/空にする(表は HANDOFF に在る)。どれも「合格」にならない事 ---
faultchk() { # faultchk <英数字の名前> <sed の式>
  local nm="$1" ex="$2" m
  m="$(mutscript "f-$nm" "$ex")"
  drill "$m" "f-$nm" good-cur.dump good-prev.dump
  chk "失敗を入れる(${nm}): 合格にならない" bash -c "test \"\$(cat '$OUTD/f-$nm.rc')\" != 0 && ! grep -q '結果: 合格' '$OUTD/f-$nm.txt'"
  chk "失敗を入れる(${nm}): 不合格か確認できないと出る" grep -qE '結果: (不合格|確認できない)' "$OUTD/f-$nm.txt"
}
faultchk age_fail 's#age "$cur_date" "$today"#nosuch "$cur_date" "$today"#'
faultchk size_empty 's#actual="$(wc -c < "$f" 2>/dev/null | tr -d . .)"#actual=""#'
faultchk free_empty "s#free_kb=\"\$(df -Pk \"\$WORK\" 2>/dev/null | awk 'NR==2{print \$4}')\"#free_kb=\"\"#"
faultchk toc_list_fail 's#"$PG_BIN/pg_restore" --list#false#'
faultchk toc_parse_fail 's#python3 -I "$LIB" toc#python3 -I "$LIB" nosuch#'
faultchk start_fail 's#"$PG_BIN/initdb"#false#'
faultchk newdb_fail 's#DROP DATABASE IF EXISTS drill WITH (FORCE)#SELEKT 1#'
faultchk logpos_empty 's#before_lines="$(wc -l < "$LOGD/server.log" 2>/dev/null | tr -d . .)"#before_lines=""#'
faultchk restore_fail 's#pgr --no-owner#false --no-owner#'
faultchk dbcounts_fail 's#^db_counts() { #db_counts() { return 1; #'
faultchk dbcounts_empty 's#^db_counts() { #db_counts() { return 0; #'
faultchk rows_empty 's#^count_rows_to() { #count_rows_to() { : > "$1"; return 0; #'
faultchk awk_fail 's#nbad="$(awk -F#nbad="$(false -F#'
faultchk fresh_fail 's#fresh_counts "$refu"#false "$refu"#'
faultchk fresh_empty 's#^fresh_counts() { #fresh_counts() { return 0; #'
faultchk refutc_fail 's#^ref_utc() { #ref_utc() { return 1; #'
faultchk compare_fail 's#compare "$WORK/rows-prev.tsv"#nosuch "$WORK/rows-prev.tsv"#'
faultchk gap_fail 's#age "$prev_date" "$cur_date"#nosuch "$prev_date" "$cur_date"#'
faultchk stop_status 's#"$PG_BIN/pg_ctl" -D "$WORK/pgdata" status#false#'
faultchk av_on 's#^autovacuum = off$#autovacuum = on#'
faultchk show_fail "s#current_setting('listen_addresses')#current_setting('no_such_setting_x')#"
faultchk tail_fail 's#tail -n +"$((before_lines + 1))" "$LOGD/server.log"#false#'
faultchk sqlstate_fail 's#sqlstate "$LOGD/restore-$tag.srv"#sqlstate "$LOGD/none.srv"#'
faultchk restoreerr_fail 's#restoreerr "$LOGD/restore-$tag.err"#restoreerr "$LOGD/none.err"#'
faultchk rows_partial 's#pgq -d drill -f "$tmp" >/dev/null 2>>"$LOGD/db.log"#pgq -d drill -f "$tmp" >/dev/null 2>>"$LOGD/db.log"; head -n 1 "$out" > "$out.p"; cat "$out.p" > "$out"#'
faultchk rows_exit_fail 's#pgq -d drill -f "$tmp" >/dev/null 2>>"$LOGD/db.log"#pgq -d drill -f "$tmp" >/dev/null 2>>"$LOGD/db.log"; return 1#'
gend drill

# ===== target(つなぎ先が固定・外の口が無い) =====
gstart
env -i PATH="$PATH" HOME="$HOME" bash "$SCRIPT" selftest-target --pg-bin "$PGB" --work-base "$SHORT" > "$OUTD/t1.txt" 2>&1; echo $? > "$OUTD/t1.rc"
chk "t1 つなぎ先を替えると触れずに止まる(終了値 2)" test "$(rc_of t1)" = 2
chk "t1 固定の形は先に通る" has t1 "固定の形: 通った"
chk "t1 停止の文" has t1 "停止: つなぎ先が固定の形と違う"
chk "t1 止まらなかった文が無い" hasnt t1 "止まらなかった"
chk "t1 起動したままの DB が無い" test "$(leftover)" = 0
for v in DATABASE_URL PGHOST PGPORT PGDATABASE PGSERVICE; do
  env -i PATH="$PATH" HOME="$HOME" "$v=prod.example.invalid-secret-value" bash "$SCRIPT" selftest-target --pg-bin "$PGB" --work-base "$SHORT" > "$OUTD/e-$v.txt" 2>&1; rc=$?
  chk "t2 $v が在ると始めずに止まる" test "$rc" = 2
  chk "t2 $v の値を出さない" bash -c "! grep -q 'secret-value' '$OUTD/e-$v.txt'"
  chk "t2 $v の名前は出す・固定の形の確認へ進まない" bash -c "grep -q '$v' '$OUTD/e-$v.txt' && ! grep -q '固定の形' '$OUTD/e-$v.txt'"
done
chk "t3 試験のあとに口が開いていない" bash -c "! lsof -nP -iTCP:54329 -sTCP:LISTEN 2>/dev/null | grep -q postgres"
chk "t3 試験のあとに起動したままの DB が無い" bash -c "! ps -ax -o command | grep -v grep | grep -q 'rdw\\..*restore-drill\\.'"
m="$(mutscript tg 's#^  if \[ -z "\$SOCK" \].*then$#  if false; then#')"
env -i PATH="$PATH" HOME="$HOME" bash "$m" selftest-target --pg-bin "$PGB" --work-base "$SHORT" > "$OUTD/mt1.txt" 2>&1; echo $? > "$OUTD/mt1.rc"
mutchk "つなぎ先の確認を外すと t1 が落ちる" test "$(rc_of mt1)" != 2
m="$(mutscript rf 's#^  refuse_foreign_env$#  :#')"
env -i PATH="$PATH" HOME="$HOME" DATABASE_URL=x bash "$m" selftest-target --pg-bin "$PGB" --work-base "$SHORT" > "$OUTD/mt2.txt" 2>&1; echo $? > "$OUTD/mt2.rc"
mutchk "環境変数の拒否を外すと t2 が落ちる" hasnt mt2 "接続先を決める環境変数"
gend target

# ===== leak(試験 j: 合言葉が出ない) =====
gstart
drill "$SCRIPT" j canary.dump good-prev.dump
chk "j わざと途中で失敗する" test "$(rc_of j)" = 1
chk "j 失敗の番号は出る(23503)" has j "23503="
chk "j 画面に合言葉が出ない" bash -c "! grep -qi '$MARK' '$OUTD/j.txt'"
chk "j 要約に合言葉が出ない" bash -c "! grep -qi '$MARK' '$OUTD/j.summary'"
chk "j 注釈(::error など)が出ない" bash -c "! grep -q '::' '$OUTD/j.txt'"
chk "j DB を止めた" has j "片付け: DB を止めた"
chk "j 起動したままの DB が無い" test "$(leftover)" = 0
# 検出器が実際に漏れを見つけられる事: わざと漏らす変異で、検出器が合言葉を見つける
m="$(mutscript lk 's#"\$LOGD/server.log" > "\$LOGD/restore-\$tag.srv"#"$LOGD/server.log" | tee "$LOGD/restore-$tag.srv"#')"
drill "$m" mj canary.dump good-prev.dump
mutchk "わざと漏らす版を検出器が見つける(1 件以上)" bash -c "test \$(grep -ci '$MARK' '$OUTD/mj.txt') -ge 1"
gend leak

exit "$RC_ALL"
