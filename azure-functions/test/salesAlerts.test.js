// 営業の朝の知らせの起動（src/lib/salesAlertsCore.js・src/functions/salesAlerts.js）の試験。外への通信・時計はすべて差し替える。
// 実行: node --test test/salesAlerts.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { runSalesAlerts, summarizeBody, ALERTS_BASE_URL, KINDS } = require("../src/lib/salesAlertsCore");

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

function harness({ fetchImpl, env = ENV_OK, attempt = 1, timeoutMs } = {}) {
  const logs = [];
  const errors = [];
  const cards = [];
  const fetchCalls = [];
  const wrapped = async (url, init) => {
    fetchCalls.push({ url, init });
    return fetchImpl(url, init, fetchCalls.length);
  };
  const run = () =>
    runSalesAlerts({
      attempt,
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

test("1 つが 500 でも残りを呼ぶ。8:00 は記録のみ（Teams へ送らない）", async () => {
  const h = harness({ fetchImpl: async (u, i, n) => fakeRes(n === 1 ? 500 : 200, okBody({ ok: n !== 1 })), attempt: 1 });
  const r = await h.run();
  assert.equal(r.outcome, "failed");
  assert.equal(h.fetchCalls.length, 3);
  assert.equal(h.cards.length, 0);
  assert.equal(h.errors.length, 1);
  assert.ok(h.logs.some((m) => m.includes("Record only")));
});

test("8:30 の失敗は Teams へちょうど 1 回（失敗した種類だけを書く）", async () => {
  const h = harness({ fetchImpl: async (u, i, n) => fakeRes(n === 3 ? 503 : 200, okBody()), attempt: 2 });
  const r = await h.run();
  assert.equal(r.outcome, "failed");
  assert.equal(h.cards.length, 1);
  assert.equal(h.cards[0].url, HOOK);
  assert.ok(h.cards[0].card.body.includes("inactivity30: HTTP 503"));
  assert.ok(!h.cards[0].card.body.includes("stage0"));
});

test("8:30 でも全部 200 なら Teams へ送らない（8:00 が済んだ日の 2 回目は平常）", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(200, okBody({ outcome: "all-already-sent", skippedDup: 2, sent: 0 })), attempt: 2 });
  const r = await h.run();
  assert.equal(r.outcome, "ok");
  assert.equal(h.cards.length, 0);
});

test("200 でも本文の ok が false なら失敗として扱う", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(200, okBody({ ok: false })), attempt: 2 });
  const r = await h.run();
  assert.equal(r.outcome, "failed");
  assert.equal(h.cards.length, 1);
});

test("時間切れは 8:30 だけ Teams へ 1 回、文言は時間切れ", async () => {
  const slow = (u, init) =>
    new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => {
        const e = new Error("aborted");
        e.name = "AbortError";
        reject(e);
      });
    });
  const h = harness({ fetchImpl: slow, attempt: 2, timeoutMs: 20 });
  const r = await h.run();
  assert.equal(r.outcome, "failed");
  assert.equal(h.fetchCalls.length, 3);
  assert.equal(h.cards.length, 1);
  assert.ok(h.cards[0].card.body.includes("時間切れ"));
});

test("通信失敗（例外）は通信失敗と書く。例外の本文は出さない", async () => {
  const h = harness({ fetchImpl: async () => { throw new Error(`boom ${MARK}`); }, attempt: 2 });
  const r = await h.run();
  assert.equal(r.outcome, "failed");
  assert.ok(h.cards[0].card.body.includes("通信失敗"));
  assert.ok(!everything(h).includes(MARK));
});

test("CRON_SECRET が無ければ何も呼ばず、通知もしない", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(200, okBody()), env: { MONITORING_TEAMS_WEBHOOK_URL: HOOK }, attempt: 2 });
  const r = await h.run();
  assert.equal(r.outcome, "no_secret");
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(h.cards.length, 0);
});

test("8:30 で Webhook 未設定なら通知を飛ばし、その旨を記録する", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(500, okBody({ ok: false })), env: { CRON_SECRET: SECRET }, attempt: 2 });
  await h.run();
  assert.equal(h.cards.length, 0);
  assert.ok(h.logs.some((m) => m.includes("WEBHOOK_URL is not set")));
});

test("ログ・通知に、秘密・本文・人の名前・種類名を出さない", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(500, okBody({ ok: false })), attempt: 2 });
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

// 時刻: 平日 JST 8:00 = UTC 23:00（曜日 UTC 日〜木）。予備は 30 分後。
test("schedule は平日 JST 8:00 と 8:30（UTC 23:00・23:30・日〜木）・起動時実行なし", () => {
  const js = fs.readFileSync(path.join(__dirname, "../src/functions/salesAlerts.js"), "utf8");
  const a = js.match(/app\.timer\("salesAlerts",\s*\{\s*schedule:\s*"0 (\d+) (\d+) \* \* ([0-9-]+)",\s*runOnStartup:\s*(\w+)/);
  const b = js.match(/app\.timer\("salesAlertsBackup",\s*\{\s*schedule:\s*"0 (\d+) (\d+) \* \* ([0-9-]+)",\s*runOnStartup:\s*(\w+)/);
  assert.ok(a && b, "schedule の行が読めない");
  assert.deepEqual(a.slice(1), ["0", "23", "0-4", "false"]);
  assert.deepEqual(b.slice(1), ["30", "23", "0-4", "false"]);
});
