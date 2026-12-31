"""受入条件 1〜5・14・16 の「作りの検査」。本物の 3 ファイルを検べ、わざと壊した版(変異)で検査が落ちる事も確かめる。
最後の行: 'RESULT ok=N NG=N mut_caught=N mut_missed=N'。公開の記録に出るので、表の名前などは書かない。"""
import os
import re
import sys

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")


def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8") as f:
        return f.read()


REAL = ".github/workflows/db-restore-drill.yml"
TEST = ".github/workflows/db-restore-drill-test.yml"
SCRIPT = "scripts/restore-drill.sh"
LIB = "scripts/restore_drill_lib.py"
# 消す命令の語(この試験のファイル自身には書かず、組み立てる)
DEL_WORDS = ("-de" + "lete", "r" + "m -", "r" + "mdir", "r" + "mtree", "un" + "link")
ALLOWED_SECRETS = {"AZURE_CLIENT_ID", "AZURE_TENANT_ID", "AZURE_SUBSCRIPTION_ID", "MONITORING_TEAMS_WEBHOOK_URL"}


def code_lines(text):
    return [l for l in text.splitlines() if not l.lstrip().startswith("#")]


def bare_status(code):
    """GitHub は run を bash -e で流す。失敗を受ける行が「命令の次の行で rc=$?」の形だと、失敗した所で段が終わる。|| rc=$? の形だけ許す。"""
    out = []
    for i, ln in enumerate(code.split("\n")):
        if re.match(r"^\s*[A-Za-z_]+=\$\?\s*$", ln) or re.search(r"\[\s+\"\$\?\"", ln):
            out.append("-e の下で失敗を受けられない行(|| rc=$? の形にする): %d 行目" % (i + 1))
    return out


def check_real(text):
    v = []
    code = "\n".join(code_lines(text))
    v += bare_status(code)
    on = re.search(r"^on:\n((?:[ ].*\n|\n)+)", code, re.M)
    keys = set(re.findall(r"^  ([a-z_]+):", on.group(1), re.M)) if on else set()
    if keys != {"workflow_dispatch"}:
        v.append("起動の種類が手動だけではない: %s" % sorted(keys))
    if "pull_request_target" in code:
        v.append("pull_request_target が在る")
    if not re.search(r"confirm:[\s\S]*?default:\s*\"-\"", code):
        v.append("confirm の既定が - ではない")
    if 'refs/heads/main' not in code or 'RUN_ATTEMPT" != "1"' not in code or 'CONFIRM" != "RUN"' not in code:
        v.append("main だけ・1 回目だけ・confirm の止める条件が欠けている")
    if not re.search(r"concurrency:\n  group: [^\n]+\n  cancel-in-progress: false", code):
        v.append("同時に 1 つ(前の実行を取り消さない)の指定が違う")
    if not re.search(r"timeout-minutes: 60\b", code):
        v.append("タイムアウト 60 分が無い")
    perm = re.search(r"^permissions:\n((?:  .*\n)+)", code, re.M)
    pset = set(l.strip() for l in perm.group(1).splitlines()) if perm else set()
    if pset != {"id-token: write", "contents: read"}:
        v.append("権限が id-token: write と contents: read だけではない")
    if re.search(r"^\s{4,}permissions:", code, re.M):
        v.append("ジョブ側で権限を足している")
    used = set(re.findall(r"secrets\.([A-Z0-9_]+)", code))
    if used - ALLOWED_SECRETS:
        v.append("許可外の secrets: %d 件" % len(used - ALLOWED_SECRETS))
    if re.search(r"DATABASE_URL|postgres(ql)?://", text, re.I):  # 注釈も含めて生の文字を探す(0 件が条件)
        v.append("DATABASE_URL または接続文字列が在る")
    if re.search(r"^\s*services:", code, re.M):
        v.append("services: が在る")
    subs = re.findall(r"az storage (\w+) (\w+)", code)
    bad = [s for s in subs if s[0] != "blob" or s[1] not in ("list", "download")]
    if bad or not subs:
        v.append("置き場への命令が list・download 以外")
    if re.search(r"az (?!storage blob (list|download))\w+", code.replace("azure/login", "")):
        v.append("az の他の命令が在る")
    if re.search(r"\bset -[a-z]*x", code):
        v.append("set -x が在る")
    if re.search(r"\$\{\{\s*runner\.", code):
        v.append("runner. をジョブの env などで使っている(起動できない)")
    if re.search(r"vars\.", code):
        v.append("変数(vars.)を使っている(置き場の名前は直書き)")
    if not re.search(r"^      STORAGE_ACCOUNT: [a-z0-9]+$", code, re.M) or not re.search(r"^      CONTAINER: [a-z0-9-]+$", code, re.M):
        v.append("置き場の名前がジョブの env の直書きではない")
    if "--today" in code:
        v.append("本物の起動に --today が在る(試験だけが使う)")
    if "GITHUB_ENV" not in code or "DRILL_ROOT" not in code:
        v.append("作業場所を最初の段で作っていない")
    if "failure() || cancelled()" not in code:
        v.append("失敗・取り消しの通知条件が無い")
    if "if: always()" not in code:
        v.append("片付けが always() ではない")
    return v


def check_test(text):
    v = []
    code = "\n".join(code_lines(text))
    v += bare_status(code)
    if "pull_request_target" in code:
        v.append("pull_request_target が在る")
    if not re.search(r"^on:\n  pull_request:", code, re.M):
        v.append("pull_request で動かない")
    if re.search(r"^  (push|schedule|workflow_dispatch):", code, re.M):
        v.append("PR 以外の起動が在る")
    perm = re.search(r"^permissions:\n((?:  .*\n)+)", code, re.M)
    if not perm or set(l.strip() for l in perm.group(1).splitlines()) != {"contents: read"}:
        v.append("権限が contents: read だけではない")
    if re.search(r"secrets\.", code):
        v.append("secrets が在る")
    if re.search(r"azure/login|\baz [a-z]|id-token|notify-failure|webhook", code, re.I):
        v.append("Azure・通知の道具が在る")
    if "leak-direct.sh" not in code:
        v.append("合言葉入りの控えで台本を直接流す段が無い")
    if re.search(r"\$\{\{\s*runner\.", code.split("steps:")[0]):
        v.append("ジョブ直下で runner. を使っている(起動できない)")
    return v


def check_script(text_script, text_lib):
    v = []
    for name, t in (("script", text_script), ("lib", text_lib)):
        c = "\n".join(code_lines(t))
        if re.search(r"\bset -[a-z]*x", c):
            v.append("%s: set -x" % name)
        if re.search(r"public\.[a-z_]+|FROM \"?[A-Z][A-Za-z]+\"?", c):
            v.append("%s: 表の名前らしい直書き" % name)
        if re.search(r"esco|blob\.core|database\.azure|neondb|escodevlop", c, re.I):
            v.append("%s: 接続先・置き場らしい名前" % name)
    if re.search(r"\bLeo\b|\bDex\b|\bKai\b", text_script + text_lib):
        v.append("公開の文に社内の役の名前が在る")
    if re.search(r"(echo|say|print)[^\n]*\$\{?(PG|DATABASE)", text_script):
        v.append("接続の値の表示")
    return v


def check_guards(text_script):
    """「失敗・測れない・空」が合格に化けないための確認が、台本に残っている事。"""
    v = []
    for need, why in (
        ('[ "$ntab" != "$nuniq" ]', "行数ファイルの重複なし・目次との一致の確認"),
        ('[ "$trc" -ne 0 ]', "記録の切り出しの終了値の確認"),
        ("'la=' ||", "外の口の設定を聞けた印"),
        ('parsed)" != "1"', "解析できた印の確認"),
        ("|| wrc=$?", "行数の書き出しの終了値の受け取り"),
        ("|| crc=$?", "戻した DB の数の取得の終了値の受け取り"),
        ("autovacuum = off", "使い捨て DB の自動の掃除を切る設定"),
        ("av=off", "自動の掃除が切れている事の実測"),
    ):
        if need not in text_script:
            v.append("確認が無い: %s" % why)
    c = "\n".join(code_lines(text_script))
    for bad, why in ((r"\blsof\b|\bss -", "待ち受けの測り(lsof・ss)は使わない"), (r"環境が原因|控えが原因", "原因の言い切りは出さない"), (r"classify", "分け方の仕組みは持たない")):
        if re.search(bad, c):
            v.append("在ってはいけない: %s" % why)
    return v


def check_nodelete(texts):
    """ファイルを消す命令が 1 つも無い事(片付けは DB を止めるだけ)。texts は {名前: 本文}"""
    v = []
    for name, t in texts.items():
        for w in DEL_WORDS:
            if w in "\n".join(code_lines(t)):
                v.append("%s: 消す命令 %s" % (name, w.strip()))
    return v


def check_runs_on(t):
    """runs-on が ubuntu-latest だけである事(消す命令を置かない前提は、1 回ごとに捨てられる機械の上だけで動く事)"""
    v = []
    vals = re.findall(r"^\s*runs-on:\s*(.+?)\s*$", "\n".join(code_lines(t)), re.M)
    if not vals or any(x != "ubuntu-latest" for x in vals):
        v.append("runs-on が ubuntu-latest だけではない: %s" % vals)
    return v


def actionlint_ok(paths):
    import shutil
    import subprocess
    exe = shutil.which("actionlint")
    if not exe:
        return None  # 手元に無ければ使わない
    return subprocess.run([exe] + paths, capture_output=True).returncode == 0


def main():
    real, test, script, lib = read(REAL), read(TEST), read(SCRIPT), read(LIB)
    ok = ng = caught = missed = 0
    out = []

    def expect(name, cond):
        nonlocal ok, ng
        if cond:
            ok += 1
        else:
            ng += 1
            out.append("NG: " + name)

    expect("本物の手動ワークフローが検査を通る", check_real(real) == [])
    expect("試験ワークフローが検査を通る", check_test(test) == [])
    expect("台本が検査を通る", check_script(script, lib) == [])
    expect("化けない確認が台本に在る", check_guards(script) == [])
    files = {"real": real, "test": test, "script": script, "lib": lib}
    for rel in ("tests/restore-drill/run-all.sh", "tests/restore-drill/fixture.sh", "tests/restore-drill/leak-direct.sh"):
        files[rel] = read(rel)
    expect("消す命令が無い(7 ファイル)", check_nodelete(files) == [])
    expect("runs-on が ubuntu-latest だけ(使い回す自前の機械では動かさない)", check_runs_on(real) == [] and check_runs_on(test) == [])
    al = actionlint_ok([os.path.join(ROOT, REAL), os.path.join(ROOT, TEST)])
    if al is not None:
        expect("actionlint を通る(手元に在る時だけ)", al)

    def mut(name, fn, text, mutate):
        nonlocal ok, ng, caught, missed
        m = mutate(text)
        assert m != text, "変異が効いていない: " + name
        if fn(m):
            ok += 1; caught += 1
        else:
            ng += 1; missed += 1; out.append("検出できず: " + name)

    R = lambda a, b: (lambda t: t.replace(a, b, 1))
    mut("実ワークフローに定期起動を足す", check_real, real, R("on:\n  workflow_dispatch:", "on:\n  schedule:\n    - cron: '0 0 * * 0'\n  workflow_dispatch:"))
    mut("実ワークフローに DATABASE_URL", check_real, real, R("env:\n      STORAGE_ACCOUNT", "env:\n      DATABASE_URL: ${{ secrets.DATABASE_URL }}\n      STORAGE_ACCOUNT"))
    mut("実ワークフローの権限を増やす", check_real, real, R("permissions:\n  id-token: write", "permissions:\n  actions: write\n  id-token: write"))
    mut("実ワークフローに書く命令", check_real, real, R("az storage blob download", "az storage blob upload"))
    mut("実ワークフローに消す命令", check_real, real, R("az storage blob list", "az storage blob delete"))
    mut("実ワークフローに services", check_real, real, R("    steps:", "    services:\n      x:\n        image: y\n    steps:"))
    mut("実ワークフローの取り消し許可", check_real, real, R("cancel-in-progress: false", "cancel-in-progress: true"))
    mut("実ワークフローのタイムアウト削除", check_real, real, R("timeout-minutes: 60", "timeout-minutes: 360"))
    mut("実ワークフローの confirm 既定", check_real, real, R('default: "-"', 'default: "RUN"'))
    mut("実ワークフローの 1 回目だけ条件を外す", check_real, real, R('"$RUN_ATTEMPT" != "1"', '"$RUN_ATTEMPT" != "99"'))
    mut("実ワークフローに set -x", check_real, real, R("set -uo pipefail\n          kv()", "set -uox pipefail\n          kv()"))
    mut("実ワークフローに許可外の secrets", check_real, real, R("secrets.AZURE_TENANT_ID", "secrets.OTHER_SECRET"))
    mut("実ワークフローの通知条件から取り消しを外す", check_real, real, R("failure() || cancelled()", "failure()"))
    mut("試験に pull_request_target", check_test, test, R("pull_request:", "pull_request_target:"))
    mut("試験に secrets", check_test, test, R("PG_BIN: /usr/lib", "X: ${{ secrets.AZURE_CLIENT_ID }}\n          PG_BIN: /usr/lib"))
    mut("試験に Azure ログイン", check_test, test, R("      - name: Install PostgreSQL 17", "      - uses: azure/login@v2\n      - name: Install PostgreSQL 17"))
    mut("試験の権限を増やす", check_test, test, R("contents: read", "contents: write"))
    mut("台本に set -x", lambda t: check_script(t, lib), script, R("set -uo pipefail", "set -uox pipefail"))
    mut("行数の照合を外す", check_guards, script, R('[ "$ntab" != "$nuniq" ]', 'false'))
    mut("切り出しの終了値を見ない", check_guards, script, R('[ "$trc" -ne 0 ]', 'false'))
    mut("自動の掃除を切る設定を外す", check_guards, script, R("autovacuum = off", "autovacuum = on"))
    mut("待ち受けの測りを足す", check_guards, script, R("set -uo pipefail", "set -uo pipefail\nlsof -i"))
    mut("原因の言い切りを足す", check_guards, script, R("set -uo pipefail", "set -uo pipefail\nsay '控えが原因'"))
    mut("外の口の設定の印を見ない", check_guards, script, R("'la=' ||", "'' ||"))
    mut("台本に表の名前の直書き", lambda t: check_script(t, lib), script, R("FROM pg_class c JOIN", "FROM public.sample_tbl, pg_class c JOIN"))

    mut("自前の機械へ向ける", check_runs_on, real, R("runs-on: ubuntu-latest", "runs-on: [self-hosted, linux]"))
    mut("消す命令を足す", lambda t: check_nodelete({"x": t}), script, R("set -uo pipefail", "set -uo pipefail\nfind /x " + DEL_WORDS[0]))
    mut("実ワークフローのジョブ env に runner.", check_real, real, R("      STORAGE_ACCOUNT: escodevlopbackup", "      STORAGE_ACCOUNT: escodevlopbackup\n      DRILL_ROOT: ${{ runner.temp }}/x"))
    mut("実ワークフローで vars. を使う", check_real, real, R("STORAGE_ACCOUNT: escodevlopbackup", "STORAGE_ACCOUNT: ${{ vars.X }}"))
    mut("実ワークフローに --today", check_real, real, R("--cur \"$DRILL_ROOT/in/cur.dump\"", "--today 20261229 --cur \"$DRILL_ROOT/in/cur.dump\""))
    mut("実ワークフローに命令の次の行の rc=$?", check_real, real, R("|| rc=$?\n          if [ \"$rc\" -ne 0 ]; then\n            echo \"一覧", "\n          rc=$?\n          if [ \"$rc\" -ne 0 ]; then\n            echo \"一覧"))
    mut("試験ワークフローに命令の次の行の st=$?", check_test, test, R("|| st=$?", "\n            st=$?"))
    mut("試験ワークフローから直接流す段を外す", check_test, test, R("leak-direct.sh", "run-all.sh"))
    mut("台本の公開の文に役の名前", lambda t: check_script(t, lib), script, R("担当が同じ控えを手元で戻して確かめる", "Leo が Dex へ回す"))

    print("\n".join(out))
    print("RESULT ok=%d NG=%d mut_caught=%d mut_missed=%d" % (ok, ng, caught, missed))
    return 1 if ng else 0


if __name__ == "__main__":
    sys.exit(main())
