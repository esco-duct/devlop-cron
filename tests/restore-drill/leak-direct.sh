#!/usr/bin/env bash
# 試験 j(GitHub の上): 合言葉(zq9xmarker)を表の名前と行の中身に入れた控えで、台本を直接流す。
# 台本の出力はそのまま画面(= GitHub の記録)へ出る。要約(GITHUB_STEP_SUMMARY)にも出る。
# 台本は途中でわざと失敗する(終了値 1)。それを「期待どおり」として、この台本は 0 で終わる。
# この台本自身は合言葉を画面に出さない(にせの控えを作る出力は捨てる)。ファイルは消さない(ランナーは機械ごと捨てられる)。
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
PGB="${PG_BIN:-/usr/lib/postgresql/17/bin}"
BASE="${RUNNER_TEMP:-/tmp}/leak-direct"
mkdir -p "$BASE/w" "$BASE/in" "$BASE/fix"
bash "$HERE/fixture.sh" "$PGB" "$BASE/fix" >/dev/null 2>&1 || { echo "にせの控えが作れません"; exit 64; }
cp "$BASE/fix/canary.dump" "$BASE/in/c.dump"
cp "$BASE/fix/good-prev.dump" "$BASE/in/p.dump"
rc=0
env -i PATH="$PATH" HOME="$HOME" GITHUB_STEP_SUMMARY="${GITHUB_STEP_SUMMARY:-/dev/null}" \
  bash "$REPO/scripts/restore-drill.sh" run --pg-bin "$PGB" --work-base "$BASE/w" --today 20261229 \
  --cur "$BASE/in/c.dump" 20261227 "$(wc -c < "$BASE/in/c.dump" | tr -d ' ')" \
  --prev "$BASE/in/p.dump" 20261220 "$(wc -c < "$BASE/in/p.dump" | tr -d ' ')" \
  > "$BASE/out.txt" 2>&1 || rc=$?
cat "$BASE/out.txt" # 画面(= 記録)へそのまま出す
if [ "$rc" -eq 1 ] && grep -q '23503=' "$BASE/out.txt" && grep -q '4 戻す' "$BASE/out.txt"; then
  echo "試験 j: 台本は戻す段まで進み、わざとの失敗(終了値 1・理由の番号 23503)で終わった → この段は合格"
  exit 0
fi
echo "試験 j: 期待どおりではなかった(終了値 ${rc}・戻す段と理由の番号 23503 が条件)"
exit 1
