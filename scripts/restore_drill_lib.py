#!/usr/bin/env python3
"""restore-drill.sh の補助(標準ライブラリだけ)。画面に出してよいのは数と段の名前だけ。

表の名前・行の中身・失敗の文は、この台本のどこにも出さない(違った表は「名前順の何番目」だけ)。
サブコマンド:
  toc <目次ファイル>                 hr_ 判定と 4 種の数を key=value で出す
  sqlstate <サーバーの記録>          理由の番号(5 桁)ごとの件数を code=件数 で出す
  compare <前の週.tsv> <今週.tsv>    消えた表・空になった表の数と、名前順の番号
  classify <段> <理由の番号の集まり>  分け方(環境/控え/未確認)を出す
  pick <一覧.tsv> <出力.kv> <名前の頭>  週次の名前(頭から最後まで一致)の控えから、日付の新しい 2 つを選ぶ(名前は出力ファイルへだけ)
  restoreerr <命令の失敗の記録>       pg_restore 自身の出力のうち、DB の失敗の付き添い以外の行の数だけを出す
  age <YYYYMMDD> <YYYYMMDD>          2 つの日付の差(日)
"""
import re
import sys
from collections import Counter

TYPES = sorted([
    "TABLE DATA", "TABLE ATTACH", "SEQUENCE OWNED BY", "SEQUENCE SET", "FK CONSTRAINT", "INDEX ATTACH",
    "CONSTRAINT", "INDEX", "TABLE", "SEQUENCE", "FUNCTION", "PROCEDURE", "TYPE", "VIEW", "MATERIALIZED VIEW",
    "MATERIALIZED VIEW DATA", "FOREIGN TABLE", "DEFAULT ACL", "DEFAULT", "ACL", "COMMENT", "EXTENSION", "SCHEMA",
    "TRIGGER", "POLICY", "RULE", "AGGREGATE", "DOMAIN", "OPERATOR", "COLLATION", "CONVERSION", "SERVER",
    "FOREIGN DATA WRAPPER", "USER MAPPING", "PUBLICATION", "SUBSCRIPTION", "STATISTICS", "EVENT TRIGGER",
    "CHECK CONSTRAINT", "ROW SECURITY", "SECURITY LABEL", "LARGE OBJECT", "BLOB", "TEXT SEARCH CONFIGURATION",
    "TEXT SEARCH DICTIONARY", "TEXT SEARCH PARSER", "TEXT SEARCH TEMPLATE", "CAST", "TRANSFORM", "LANGUAGE",
    "ACCESS METHOD", "OPERATOR CLASS", "OPERATOR FAMILY", "SHELL TYPE", "ENCODING", "STDSTRINGS", "SEARCHPATH",
    "TABLESPACE", "PUBLICATION TABLE", "PUBLICATION TABLES IN SCHEMA", "INDEX ATTACH",
], key=lambda t: -len(t))
HR_STOP_TYPES = {"TABLE", "TABLE DATA", "SEQUENCE", "SEQUENCE SET", "SEQUENCE OWNED BY"}
# 外へつながりうる物(接続先・接続の設定・外部表・購読)。1 件でも在れば、戻す前に止める
EXT_STOP_TYPES = ("SERVER", "USER MAPPING", "FOREIGN TABLE", "SUBSCRIPTION")
LINE = re.compile(r"^\d+; \d+ \d+ (.+)$")
ENV_CODES = {"42704", "58P01", "0A000", "53100"}


def parse_toc(path):
    rows = []
    with open(path, encoding="utf-8", errors="replace") as f:
        for raw in f:
            if raw.startswith(";"):
                continue
            m = LINE.match(raw.rstrip("\n"))
            if not m:
                continue
            rest = m.group(1)
            typ = next((t for t in TYPES if rest.startswith(t + " ")), None)
            if typ is None:
                continue
            fields = rest[len(typ) + 1:].split(" ")
            name = fields[1] if len(fields) > 1 else ""
            rows.append((typ, name))
    return rows


def cmd_toc(path):
    rows = parse_toc(path)
    if not rows:
        print("readable=0")
        return 3
    hr_stop = sum(1 for t, n in rows if t in HR_STOP_TYPES and n.startswith("hr_"))
    hr_other = sum(1 for t, n in rows if t not in HR_STOP_TYPES and n.startswith("hr_"))
    c = Counter(t for t, _ in rows)
    print("readable=1")
    print("hr_stop=%d" % hr_stop)
    print("hr_other=%d" % hr_other)
    print("tables=%d" % c["TABLE"])
    print("constraints=%d" % c["CONSTRAINT"])
    print("indexes=%d" % c["INDEX"])
    print("fks=%d" % c["FK CONSTRAINT"])
    print("ext_stop=%d" % sum(c[t] for t in EXT_STOP_TYPES))
    return 0


SQLSTATE = re.compile(r"^([0-9A-Z]{5}) (ERROR|FATAL|PANIC|WARNING):")


def cmd_sqlstate(path):
    """parsed=1 は「読めて解析できた」印。読めない時は parsed=0 で終了値 3(空の記録=件数 0 とは分ける)。"""
    c = Counter()
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            for line in f:
                m = SQLSTATE.match(line)
                if m:
                    c[(m.group(1), m.group(2))] += 1
    except OSError:
        print("parsed=0")
        return 3
    print("parsed=1")
    errs = sum(v for (code, lvl), v in c.items() if lvl != "WARNING")
    warns = sum(v for (code, lvl), v in c.items() if lvl == "WARNING")
    print("errors=%d" % errs)
    print("warnings=%d" % warns)
    byc = Counter()
    for (code, lvl), v in c.items():
        if lvl != "WARNING":
            byc[code] += v
    for code in sorted(byc):
        print("code_%s=%d" % (code, byc[code]))
    return 0


def read_tsv(path):
    out = {}
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.rstrip("\n")
            if not line:
                continue
            name, _, n = line.partition("\t")
            out[name] = None if n in ("", "\\N") else int(n)
    return out


def cmd_compare(prev_path, cur_path):
    """parsed=1 は「2 つとも読めて解析できた」印。読めない・数でない値が在る時は parsed=0 で終了値 3。"""
    try:
        prev, cur = read_tsv(prev_path), read_tsv(cur_path)
    except (OSError, ValueError):
        print("parsed=0")
        return 3
    print("parsed=1")
    names = sorted(set(prev) | set(cur))
    rank = {n: i + 1 for i, n in enumerate(names)}
    missing = sorted(rank[n] for n in prev if n not in cur)
    emptied = sorted(rank[n] for n in prev if n in cur and (prev[n] or 0) > 0 and cur[n] == 0)
    print("missing=%d" % len(missing))
    print("emptied=%d" % len(emptied))
    print("missing_rank=%s" % ",".join(map(str, missing)))
    print("emptied_rank=%s" % ",".join(map(str, emptied)))
    return 0


def cmd_classify(stage, codes):
    codes = [c for c in codes.split(",") if c]
    if stage == "toc":
        print("class=suspect")
    elif stage == "size":
        print("class=env")
    elif stage == "restore":
        if not codes:
            print("class=suspect")
        elif all(c in ENV_CODES for c in codes):
            print("class=env")
        else:
            print("class=suspect")
    else:
        print("class=unknown")
    return 0


def cmd_pick(list_path, out_path, prefix):
    """一覧(名前<TAB>大きさ)から、<頭><YYYYMMDD>.dump と頭から最後まで一致する控えだけを選び、日付が新しい 2 つ。
    2 つ無ければ止める。名前は出力ファイルへだけ(画面に出さない)。"""
    pat = re.compile(r"^" + re.escape(prefix) + r"(\d{8})\.dump$")
    by_date = {}
    with open(list_path, encoding="utf-8", errors="replace") as f:
        for line in f:
            name, _, size = line.rstrip("\n").partition("\t")
            m = pat.match(name)
            if m and size.isdigit():
                by_date.setdefault(m.group(1), (name, size))
    dates = sorted(by_date, reverse=True)
    print("found=%d" % len(dates))
    if len(dates) < 2:
        return 4
    with open(out_path, "w", encoding="utf-8") as o:
        for tag, d in (("cur", dates[0]), ("prev", dates[1])):
            o.write("%s_name=%s\n%s_date=%s\n%s_size=%s\n" % (tag, by_date[d][0], tag, d, tag, by_date[d][1]))
    print("cur_date=%s" % dates[0])
    print("prev_date=%s" % dates[1])
    return 0


def cmd_restoreerr(path):
    """pg_restore 自身の出力。DB の失敗に付き添う行(失敗の知らせ・実行した命令・無視した数)以外の行の数だけを出す(文は出さない)。"""
    other = 0
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            for line in f:
                t = line.rstrip("\n")
                if not t.startswith("pg_restore:"):
                    continue  # 付き添いの行(Command was ... など)
                if ("could not execute query" in t or "errors ignored on restore" in t or "from TOC entry" in t):
                    continue
                # DB の失敗に必ず付き添う、どこを処理していたかの行
                if t.startswith(("pg_restore: while INITIALIZING:", "pg_restore: while PROCESSING TOC:", "pg_restore: while FINALIZING:",
                                 "pg_restore: error: while INITIALIZING:", "pg_restore: error: while PROCESSING TOC:", "pg_restore: error: while FINALIZING:")):
                    continue
                other += 1
    except OSError:
        print("other=-1")
        return 3
    print("other=%d" % other)
    return 0


def cmd_age(a, b):
    import datetime
    try:
        d = (datetime.datetime.strptime(b, "%Y%m%d") - datetime.datetime.strptime(a, "%Y%m%d")).days
    except ValueError:
        print("days=-999")
        return 3
    print("days=%d" % d)
    return 0


def main(argv):
    if len(argv) < 2:
        return 64
    cmd = argv[1]
    if cmd == "toc" and len(argv) == 3:
        return cmd_toc(argv[2])
    if cmd == "sqlstate" and len(argv) == 3:
        return cmd_sqlstate(argv[2])
    if cmd == "compare" and len(argv) == 4:
        return cmd_compare(argv[2], argv[3])
    if cmd == "pick" and len(argv) == 5:
        return cmd_pick(argv[2], argv[3], argv[4])
    if cmd == "restoreerr" and len(argv) == 3:
        return cmd_restoreerr(argv[2])
    if cmd == "age" and len(argv) == 4:
        return cmd_age(argv[2], argv[3])
    if cmd == "classify" and len(argv) == 4:
        return cmd_classify(argv[2], argv[3])
    return 64


if __name__ == "__main__":
    sys.exit(main(sys.argv))
