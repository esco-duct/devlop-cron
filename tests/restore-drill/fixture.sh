#!/usr/bin/env bash
# 試験用の「にせの控え」を作る(にせのデータだけ。本物の表の名前・中身は一切使わない)。
# 使い方: fixture.sh <PG_BIN> <出力フォルダ>
# 出力: <出力>/good-cur.dump(日付 20261227)・good-prev.dump(20261220)と、変えた版(下)
#   hr-table.dump(勤怠の表が在る)・hr-func.dump(勤怠の関数だけ)・missing-table.dump・emptied-table.dump
#   fdw.dump(数えられない表)・old-ts.dump(時刻が全部古い)・canary.dump(合言葉入り)
set -euo pipefail
PGB="$1"; OUT="$2"
mkdir -p "$OUT"
BASE="$(mktemp -d "$OUT/fx.XXXXXX")"
SOCK="$BASE/s"; mkdir -p "$SOCK"
export PGHOST="$SOCK" PGPORT=54330 PGUSER=fx PGDATABASE=postgres
"$PGB/initdb" -D "$BASE/d" -U fx --auth=trust -E UTF8 --no-sync >/dev/null
cat >> "$BASE/d/postgresql.conf" <<CONF
listen_addresses = ''
unix_socket_directories = '$SOCK'
port = 54330
fsync = off
CONF
"$PGB/pg_ctl" -D "$BASE/d" -l "$BASE/log" -w start >/dev/null
trap '"$PGB/pg_ctl" -D "$BASE/d" -m immediate stop >/dev/null 2>&1 || true' EXIT

q() { "$PGB/psql" -X -q -v ON_ERROR_STOP=1 "$@"; }

# build <名前> <基準の時刻 'YYYY-MM-DD HH:MM:SS'> <行の多さ 1|2> [環境変数で変える]
build() {
  local name="$1" ts="$2" more="$3"
  q -d postgres -c "DROP DATABASE IF EXISTS fx WITH (FORCE)" -c "CREATE DATABASE fx"
  q -d fx <<SQL
CREATE TABLE drill_sample_a (id serial PRIMARY KEY, name text NOT NULL UNIQUE, qty int CHECK (qty >= 0),
  "createdAt" timestamp NOT NULL, "updatedAt" timestamp NOT NULL);
CREATE INDEX drill_sample_a_qty ON drill_sample_a (qty);
CREATE TABLE drill_sample_b (id serial PRIMARY KEY, a_id int REFERENCES drill_sample_a(id), note text,
  "createdAt" timestamp, "updatedAt" timestamp);
CREATE TABLE drill_sample_c (id int PRIMARY KEY, v text, "createdAt" timestamp);
CREATE TABLE drill_sample_d (id int PRIMARY KEY, v text);
CREATE TABLE drill_sample_e (id int, x text);
CREATE UNIQUE INDEX drill_sample_e_ux ON drill_sample_e (x);
CREATE TABLE drill_sample_p (id int, k int, "createdAt" timestamp, PRIMARY KEY (id, k)) PARTITION BY RANGE (k);
CREATE TABLE drill_sample_p1 PARTITION OF drill_sample_p FOR VALUES FROM (0) TO (100);
CREATE TABLE drill_sample_p2 PARTITION OF drill_sample_p FOR VALUES FROM (100) TO (200);
CREATE INDEX drill_sample_p_k ON drill_sample_p (k);
INSERT INTO drill_sample_a (name, qty, "createdAt", "updatedAt") SELECT 'n' || g, g, '$ts', '$ts' FROM generate_series(1, 3 * $more) g;
INSERT INTO drill_sample_b (a_id, note, "createdAt", "updatedAt") SELECT g, 'x', '$ts', '$ts' FROM generate_series(1, 2 * $more) g;
INSERT INTO drill_sample_c SELECT g, 'v', '$ts' FROM generate_series(1, 2 * $more) g;
INSERT INTO drill_sample_d SELECT g, 'v' FROM generate_series(1, $more) g;
INSERT INTO drill_sample_e SELECT g, 'x' || g FROM generate_series(1, $more) g;
INSERT INTO drill_sample_p SELECT g, g * 20, '$ts' FROM generate_series(1, 5 * $more) g WHERE g * 20 < 200;
SQL
  if [ -n "${X_P_TS:-}" ]; then q -d fx -c "UPDATE drill_sample_p SET \"createdAt\" = '$X_P_TS'"; fi
  if [ -n "${X_HR_TABLE:-}" ]; then q -d fx -c "CREATE TABLE hr_sample_one (id serial PRIMARY KEY, v text); INSERT INTO hr_sample_one (v) VALUES ('x')"; fi
  if [ -n "${X_HR_FUNC:-}" ]; then q -d fx -c "CREATE FUNCTION hr_sample_fn() RETURNS int LANGUAGE sql AS 'select 1'"; fi
  if [ -n "${X_DROP_TABLE:-}" ]; then q -d fx -c "DROP TABLE $X_DROP_TABLE"; fi
  if [ -n "${X_EMPTY_TABLE:-}" ]; then q -d fx -c "DELETE FROM $X_EMPTY_TABLE"; fi
  if [ -n "${X_FDW:-}" ]; then q -d fx -c "CREATE EXTENSION file_fdw; CREATE SERVER drill_srv FOREIGN DATA WRAPPER file_fdw; CREATE FOREIGN TABLE drill_sample_ft (a text) SERVER drill_srv OPTIONS (filename '/nonexistent/none.csv', format 'csv')"; fi
  if [ -n "${X_CANARY:-}" ]; then # 合言葉(zq9xmarker)を表の名前と行の中身に入れ、戻す途中でわざと失敗させる(親の無い子の行 = 23503)
    q -d fx -c "CREATE TABLE t_zq9xmarker_parent (k text PRIMARY KEY); CREATE TABLE t_zq9xmarker_child (k text); ALTER TABLE t_zq9xmarker_child DISABLE TRIGGER ALL; INSERT INTO t_zq9xmarker_child VALUES ('zq9xmarker-row'); ALTER TABLE t_zq9xmarker_child ADD CONSTRAINT zq9xmarker_fk FOREIGN KEY (k) REFERENCES t_zq9xmarker_parent(k) NOT VALID"
    q -d fx -c "UPDATE pg_constraint SET convalidated = true WHERE conname = 'zq9xmarker_fk'"
  fi
  if [ -n "${X_TRGM:-}" ]; then q -d fx -c "CREATE EXTENSION pg_trgm; CREATE TABLE drill_sample_t (id int PRIMARY KEY, v text); INSERT INTO drill_sample_t VALUES (1,'a'); CREATE INDEX drill_sample_t_trgm ON drill_sample_t USING gin (v gin_trgm_ops)"; fi
  "$PGB/pg_dump" --format=custom --no-owner --no-acl ${X_DUMPARG:-} --dbname=fx -f "$OUT/$name"
}

NEW='2026-12-26 10:00:00'
build good-prev.dump '2026-12-18 10:00:00' 1
build good-cur.dump "$NEW" 2
X_HR_TABLE=1 build hr-table.dump "$NEW" 2
X_HR_FUNC=1 build hr-func.dump "$NEW" 2
X_DROP_TABLE=drill_sample_d build missing-table.dump "$NEW" 2
X_EMPTY_TABLE=drill_sample_c build emptied-table.dump "$NEW" 2
X_FDW=1 build fdw.dump "$NEW" 2
build future-ts.dump '2027-01-05 10:00:00' 2
X_P_TS='2026-12-26 10:00:00' build partonly.dump '2026-12-10 10:00:00' 2
build old-ts.dump '2026-12-10 10:00:00' 2
X_CANARY=1 build canary.dump "$NEW" 2
X_TRGM=1 X_DUMPARG=--exclude-extension=pg_trgm build envonly.dump "$NEW" 2
X_TRGM=1 X_CANARY=1 X_DUMPARG=--exclude-extension=pg_trgm build mixed.dump "$NEW" 2
head -c "$(( $(wc -c < "$OUT/good-cur.dump") / 2 ))" "$OUT/good-cur.dump" > "$OUT/truncated.dump"
ls "$OUT" | grep -c 'dump$'
