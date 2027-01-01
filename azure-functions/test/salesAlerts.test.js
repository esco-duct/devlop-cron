// 営業の朝の知らせの起動（src/lib/salesAlertsCore.js・src/functions-off/salesAlerts.js）の試験。外への通信・時計はすべて差し替える。
// 実行: node --test test/salesAlerts.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { runSalesAlerts, runSalesAlertsOrThrow, FAILURE_MESSAGE, summarizeBody, ALERTS_BASE_URL, KINDS } = require("../src/lib/salesAlertsCore");

// 外への通信を塞ぐ: この試験の間、本物の fetch は呼ぶと必ず落ちる。口は偽物（引数）だけを使う。
const blockedCalls = [];
globalThis.fetch = async (u) => {
  blockedCalls.push(String(u));
  throw new Error("external fetch is blocked in tests");
};

const SECRET = "test-secret-value";
const HOOK = "https://example.invalid/hook";
const ENV_OK = { CRON_SECRET: SECRET, MONITORING_TEAMS_WEBHOOK_URL: HOOK };
// 試験用の架空の応答本文。ログ・投稿に出てはいけない値（人名・メール・本文・種類名）を含める。
const MARK = "目印ゼロ号";
const okBody = (extra = {}) =>
  JSON.stringify({ ok: true, kind: "stage0", planned: { "type-a-mark": 2 }, created: { "type-a-mark": 1 }, failed: 0, approverCount: 3, recipients: 2, sent: 2, noChannel: 0, personName: MARK, mail: "fake@example.invalid", ...extra });

function fakeRes(status, text) {
  return { status, text: async () => text };
}

function harness({ fetchImpl, env = ENV_OK, timeoutMs, runner = runSalesAlerts } = {}) {
  const logs = [];
  const errors = [];
  const cards = [];
  const fetchCalls = [];
  const wrapped = async (url, init) => {
    fetchCalls.push({ url, init });
    return fetchImpl(url, init, fetchCalls.length);
  };
  const run = () =>
    runner({
      env,
      fetchImpl: wrapped,
      postCard: async (url, card) => {
        cards.push({ url, card });
        return 200;
      },
      log: (m) => logs.push(m),
      error: (m) => errors.push(m),
      timeoutMs,
    });
  return { run, logs, errors, cards, fetchCalls };
}
const everything = (h) => [...h.logs, ...h.errors, JSON.stringify(h.cards.map((c) => c.card))].join("\n");

test("3 種類を GitHub 版と同じ順に 1 回ずつ POST で呼ぶ（Bearer・kind つき）", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(200, okBody()) });
  const r = await h.run();
  assert.equal(r.outcome, "ok");
  assert.deepEqual(KINDS, ["stage0", "stage5", "inactivity30"]);
  assert.deepEqual(h.fetchCalls.map((c) => c.url), KINDS.map((k) => `${ALERTS_BASE_URL}?kind=${k}`));
  for (const c of h.fetchCalls) {
    assert.equal(c.init.method, "POST");
    assert.equal(c.init.headers.Authorization, `Bearer ${SECRET}`);
    assert.ok(!/dryRun/.test(c.url), "本番の動き（dryRun なし）");
  }
  assert.equal(h.cards.length, 0);
  assert.equal(h.errors.length, 0);
  assert.ok(h.logs.some((m) => m.includes("completed")));
  assert.deepEqual(blockedCalls, []);
});

test("1 つが 500 でも残りの 2 つも呼び、Teams へ 1 回だけ知らせる", async () => {
  const h = harness({ fetchImpl: async (u, i, n) => fakeRes(n === 1 ? 500 : 200, okBody({ ok: n !== 1 })) });
  const r = await h.run();
  assert.equal(r.outcome, "failed");
  assert.equal(h.fetchCalls.length, 3);
  assert.equal(h.cards.length, 1);
  assert.equal(h.errors.length, 1);
  assert.ok(h.cards[0].card.body.includes("stage0: HTTP 500"));
});

test("失敗は Teams へちょうど 1 回（失敗した種類だけを書く）", async () => {
  const h = harness({ fetchImpl: async (u, i, n) => fakeRes(n === 3 ? 503 : 200, okBody()) });
  const r = await h.run();
  assert.equal(r.outcome, "failed");
  assert.equal(h.cards.length, 1);
  assert.equal(h.cards[0].url, HOOK);
  assert.ok(h.cards[0].card.body.includes("inactivity30: HTTP 503"));
  assert.ok(!h.cards[0].card.body.includes("stage0"));
});

test("全部 200 で ok:true なら Teams へ送らない（受け口が「作成済み・送信済み」と返す日の流し直しも平常）", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(200, okBody({ outcome: "all-already-sent", skippedDup: 2, sent: 0 })) });
  const r = await h.run();
  assert.equal(r.outcome, "ok");
  assert.equal(h.cards.length, 0);
});

test("200 でも本文の ok が false なら失敗として扱う", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(200, okBody({ ok: false })) });
  const r = await h.run();
  assert.equal(r.outcome, "failed");
  assert.equal(h.cards.length, 1);
});

test("時間切れは Teams へ 1 回、文言は時間切れ", async () => {
  const slow = (u, init) =>
    new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => {
        const e = new Error("aborted");
        e.name = "AbortError";
        reject(e);
      });
    });
  const h = harness({ fetchImpl: slow, timeoutMs: 20 });
  const r = await h.run();
  assert.equal(r.outcome, "failed");
  assert.equal(h.fetchCalls.length, 3);
  assert.equal(h.cards.length, 1);
  assert.ok(h.cards[0].card.body.includes("時間切れ"));
});

test("通信失敗（例外）は通信失敗と書く。例外の本文は出さない", async () => {
  const h = harness({ fetchImpl: async () => { throw new Error(`boom ${MARK}`); } });
  const r = await h.run();
  assert.equal(r.outcome, "failed");
  assert.ok(h.cards[0].card.body.includes("通信失敗"));
  assert.ok(!everything(h).includes(MARK));
});

test("CRON_SECRET が無ければ何も呼ばず、Teams へ 1 回だけ知らせる", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(200, okBody()), env: { MONITORING_TEAMS_WEBHOOK_URL: HOOK } });
  const r = await h.run();
  assert.equal(r.outcome, "no_secret");
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(h.cards.length, 1);
  assert.ok(h.cards[0].card.body.includes("設定なし"));
  assert.ok(!everything(h).includes(SECRET));
});

test("Webhook 未設定なら通知を飛ばし、その旨を記録する", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(500, okBody({ ok: false })), env: { CRON_SECRET: SECRET } });
  await h.run();
  assert.equal(h.cards.length, 0);
  assert.ok(h.logs.some((m) => m.includes("WEBHOOK_URL is not set")));
});

test("ログ・通知に、秘密・本文・人の名前・種類名を出さない", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(500, okBody({ ok: false })) });
  await h.run();
  const all = everything(h);
  for (const bad of [SECRET, MARK, "fake@example.invalid", "type-a-mark"]) assert.ok(!all.includes(bad), `漏れ: ${bad}`);
});

test("summarizeBody: 件数・真偽・固定語だけ。入れ物は合計に直し、JSON でなければ空", () => {
  assert.deepEqual(summarizeBody(okBody()), { ok: true, planned: 2, created: 1, failed: 0, approverCount: 3, recipients: 2, sent: 2, noChannel: 0 });
  assert.deepEqual(summarizeBody("not json"), {});
  assert.deepEqual(summarizeBody(JSON.stringify({ skipped: "company-closure", outcome: "all-already-sent", reason: MARK })), { skipped: "company-closure", outcome: "all-already-sent" });
  assert.deepEqual(summarizeBody(JSON.stringify({ skipped: `漏れ ${MARK}`, outcome: "has space" })), {});
});

// 時刻: 平日 JST 8:00 = UTC 23:00（曜日 UTC 日〜木）。予備の起動は無い。
test("schedule は平日 JST 8:00 の 1 本だけ（UTC 23:00・日〜木）・起動時実行なし・予備の関数が無い", () => {
  const js = fs.readFileSync(path.join(__dirname, "../src/functions-off/salesAlerts.js"), "utf8");
  const a = js.match(/app\.timer\("salesAlerts",\s*\{\s*schedule:\s*"0 (\d+) (\d+) \* \* ([0-9-]+)",\s*runOnStartup:\s*(\w+)/);
  assert.ok(a, "schedule の行が読めない");
  assert.deepEqual(a.slice(1), ["0", "23", "0-4", "false"]);
  assert.equal((js.match(/app\.timer\(/g) || []).length, 1, "app.timer は 1 つだけ");
  assert.ok(!/Backup/.test(js));
});

// ---- 失敗が「成功」に見えない事（実行の履歴）・成功にする条件 ----
// 6 つの形: 500・設定なし・HTML・空の {}・ok:false・正常。
const HTML_BODY = "<html><body>Sign in</body></html>";
const SHAPES = [
  { name: "500", env: ENV_OK, fetchImpl: async () => fakeRes(500, okBody({ ok: false })), fails: true },
  { name: "設定なし（CRON_SECRET 無し・1 件も流していない）", env: { MONITORING_TEAMS_WEBHOOK_URL: HOOK }, fetchImpl: async () => fakeRes(200, okBody()), fails: true },
  { name: "200 で HTML", env: ENV_OK, fetchImpl: async () => fakeRes(200, HTML_BODY), fails: true },
  { name: "200 で空の {}", env: ENV_OK, fetchImpl: async () => fakeRes(200, "{}"), fails: true },
  { name: "200 で ok:false", env: ENV_OK, fetchImpl: async () => fakeRes(200, okBody({ ok: false })), fails: true },
  { name: "正常（200 で ok:true）", env: ENV_OK, fetchImpl: async () => fakeRes(200, okBody()), fails: false },
];

for (const shape of SHAPES) {
  test(`終わり方: ${shape.name} → ${shape.fails ? "固定の文の例外で終わる" : "例外なしで終わる"}`, async () => {
    const h = harness({ fetchImpl: shape.fetchImpl, env: shape.env, runner: runSalesAlertsOrThrow });
    if (shape.fails) {
      await assert.rejects(h.run(), (e) => {
        assert.equal(e.message, FAILURE_MESSAGE); // 固定の文だけ
        assert.ok(!e.message.includes(SECRET) && !e.message.includes(MARK));
        return true;
      });
    } else {
      await assert.doesNotReject(h.run());
    }
  });
}

test("例外で終わる前に、3 種類を全部流し、決めた通知（Teams 1 回）を済ませている", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(200, HTML_BODY), runner: runSalesAlertsOrThrow });
  await assert.rejects(h.run());
  assert.equal(h.fetchCalls.length, 3);
  assert.equal(h.cards.length, 1);
  assert.ok(h.cards[0].card.body.includes("応答が想定外"));
  assert.ok(!everything(h).includes("Sign in"));
});

test("失敗の通知は 1 回だけ（失敗した種類が複数でも 1 枚）・成功は 0 回・設定なしも 1 回", async () => {
  const bad = harness({ fetchImpl: async () => fakeRes(500, okBody({ ok: false })), runner: runSalesAlertsOrThrow });
  await assert.rejects(bad.run());
  assert.equal(bad.fetchCalls.length, 3);
  assert.equal(bad.cards.length, 1);
  const good = harness({ fetchImpl: async () => fakeRes(200, okBody()), runner: runSalesAlertsOrThrow });
  await assert.doesNotReject(good.run());
  assert.equal(good.fetchCalls.length, 3);
  assert.equal(good.cards.length, 0);
  const none = harness({ fetchImpl: async () => fakeRes(200, okBody()), env: { MONITORING_TEAMS_WEBHOOK_URL: HOOK }, runner: runSalesAlertsOrThrow });
  await assert.rejects(none.run());
  assert.equal(none.fetchCalls.length, 0);
  assert.equal(none.cards.length, 1);
});

test("200 でも ok が true でない物（HTML・空の {}・ok:false・ok が文字列）は成功にしない", async () => {
  for (const body of [HTML_BODY, "{}", okBody({ ok: false }), JSON.stringify({ ok: "true" }), ""]) {
    const h = harness({ fetchImpl: async () => fakeRes(200, body) });
    const r = await h.run();
    assert.equal(r.outcome, "failed", `成功扱いになった: ${body.slice(0, 20)}`);
  }
});

test("自動のやり直し（retry）を付けていない（host.json・関数の定義）", () => {
  const host = fs.readFileSync(path.join(__dirname, "../host.json"), "utf8");
  const js = fs.readFileSync(path.join(__dirname, "../src/functions-off/salesAlerts.js"), "utf8");
  assert.ok(!/"retry"/.test(host));
  assert.ok(!/retry\s*:/.test(js));
});

test("関数の登録は、失敗で例外に終わる版（runSalesAlertsOrThrow）を使っている", () => {
  const js = fs.readFileSync(path.join(__dirname, "../src/functions-off/salesAlerts.js"), "utf8");
  assert.ok(/return runSalesAlertsOrThrow\(\{/.test(js));
  assert.ok(!/return runSalesAlerts\(\{/.test(js));
});
// 定期の起動元は GitHub の 1 本だけ(Azure には置いていない)。手動の確認用の workflow_dispatch も残す。
test("GitHub 版 sales-alerts.yml に schedule(cron)が 1 本在り、手動起動も残っている", () => {
  const yml = fs.readFileSync(path.join(__dirname, "../../.github/workflows/sales-alerts.yml"), "utf8");
  assert.equal((yml.match(/^\s*-\s*cron:\s*"0 23 \* \* 0-4"/gm) || []).length, 1, "平日 JST 8:00 の cron が 1 本");
  assert.equal((yml.match(/^\s*-?\s*cron:/gm) || []).length, 1, "cron は 1 本だけ");
  assert.ok(/^\s*schedule:/m.test(yml));
  assert.ok(/workflow_dispatch:/.test(yml));
  assert.ok(/default:\s*true/.test(yml), "手動の既定は dry_run=true");
});

test("予備の起動・GitHub の定期実行が残っていない（src に予備の起動の記述が無い）", () => {
  const base = path.join(__dirname, "..");
  const core = fs.readFileSync(path.join(base, "src/lib/salesAlertsCore.js"), "utf8");
  const fn = fs.readFileSync(path.join(base, "src/functions-off/salesAlerts.js"), "utf8");
  for (const t of [core, fn]) assert.ok(!/salesAlertsBackup|8:30 \(backup\)/.test(t));
  assert.ok(!/attempt/.test(core), "attempt（1 本目・予備の区別）が残っている");
});
