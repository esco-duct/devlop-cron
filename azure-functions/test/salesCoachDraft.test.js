// 営業コーチ下書きの起動（src/lib/salesCoachDraftCore.js）の試験。外への通信はすべて差し替える。
// 実行: node --test test/
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { runSalesCoachDraft, summarizeBody, COACH_DRAFT_URL, REQUEST_TIMEOUT_MS } = require("../src/lib/salesCoachDraftCore");

const SECRET = "test-secret-value";
const ENV_OK = { CRON_SECRET: SECRET, MONITORING_TEAMS_WEBHOOK_URL: "https://example.invalid/hook" };
// 試験用の架空の応答本文。ログ・投稿に出てはいけない値（人名・メール・本文）を含める。
const SECRET_BODY = JSON.stringify({ ok: true, members: 2, created: 1, drafts: 1, notifyMissing: 0, personName: "架空 太郎", mail: "fake@example.invalid", detail: "指示の本文サンプル" });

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
    return fetchImpl(url, init);
  };
  const run = () =>
    runSalesCoachDraft({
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

test("200 は完了を記録し、Teams へは送らない", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(200, SECRET_BODY), attempt: 2 });
  const r = await h.run();
  assert.equal(r.status, 200);
  assert.equal(r.outcome, "ok");
  assert.equal(h.cards.length, 0);
  assert.equal(h.errors.length, 0);
  assert.ok(h.logs.some((m) => m.includes("completed")));
});

test("503 の 1:13 は記録のみ（Teams へ送らない）", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(503, SECRET_BODY), attempt: 1 });
  const r = await h.run();
  assert.equal(r.status, 503);
  assert.equal(r.outcome, "http_error");
  assert.equal(h.cards.length, 0);
  assert.equal(h.errors.length, 1);
});

test("503 の 4:43 は Teams へちょうど1回", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(503, SECRET_BODY), attempt: 2 });
  const r = await h.run();
  assert.equal(r.status, 503);
  assert.equal(h.cards.length, 1);
  assert.equal(h.cards[0].url, ENV_OK.MONITORING_TEAMS_WEBHOOK_URL);
});

test("時間切れは 4:43 だけ Teams へ1回、文言は時間切れ", async () => {
  const slowFetch = (url, init) =>
    new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => {
        const e = new Error("aborted");
        e.name = "AbortError";
        reject(e);
      });
    });
  const h = harness({ fetchImpl: slowFetch, attempt: 2, timeoutMs: 20 });
  const r = await h.run();
  assert.equal(r.outcome, "timeout");
  assert.equal(h.cards.length, 1);
  assert.ok(h.cards[0].card.body.includes("時間切れ"));
  assert.ok(h.logs.some((m) => m.includes("timeout")));
});

test("時間切れは 1:13 では記録のみ", async () => {
  const slowFetch = (url, init) =>
    new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => {
        const e = new Error("aborted");
        e.name = "AbortError";
        reject(e);
      });
    });
  const h = harness({ fetchImpl: slowFetch, attempt: 1, timeoutMs: 20 });
  await h.run();
  assert.equal(h.cards.length, 0);
});

test("通信失敗（network）は 4:43 だけ Teams へ1回、本文の例外文は出さない", async () => {
  const h = harness({
    fetchImpl: async () => {
      throw new TypeError("secret internal detail https://portal.esco-duct.com/x?token=abc");
    },
    attempt: 2,
  });
  const r = await h.run();
  assert.equal(r.outcome, "network");
  assert.equal(h.cards.length, 1);
  assert.ok(h.cards[0].card.body.includes("通信失敗"));
  const everything = [...h.logs, ...h.errors, JSON.stringify(h.cards)].join("\n");
  assert.ok(!everything.includes("token=abc"));
  assert.ok(!everything.includes("internal detail"));
});

test("CRON_SECRET が無いと要求を送らず、通知もしない", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(200, SECRET_BODY), env: {}, attempt: 2 });
  const r = await h.run();
  assert.equal(r.outcome, "no_secret");
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(h.cards.length, 0);
});

test("要求の形: GET・正しい URL・Bearer", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(200, "{}"), attempt: 1 });
  await h.run();
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.fetchCalls[0].url, "https://portal.esco-duct.com/api/sales/coach-draft");
  assert.equal(COACH_DRAFT_URL, "https://portal.esco-duct.com/api/sales/coach-draft");
  assert.equal(h.fetchCalls[0].init.method, "GET");
  assert.equal(h.fetchCalls[0].init.headers.Authorization, `Bearer ${SECRET}`);
});

test("応答本文・人の名前・メールはログにも Teams にも出ない", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(503, SECRET_BODY), attempt: 2 });
  await h.run();
  const everything = [...h.logs, ...h.errors, JSON.stringify(h.cards)].join("\n");
  assert.ok(!everything.includes("架空 太郎"));
  assert.ok(!everything.includes("fake@example.invalid"));
  assert.ok(!everything.includes("指示の本文サンプル"));
  assert.ok(!everything.includes(SECRET));
});

test("件数だけ記録する（作成 0 件も見える）", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(200, JSON.stringify({ ok: true, members: 2, created: 0, alreadyOrFull: 2, skipped: "ai_off" })), attempt: 2 });
  await h.run();
  const counts = h.logs.find((m) => m.includes("counts:"));
  assert.ok(counts.includes('"created":0'));
  assert.ok(counts.includes('"alreadyOrFull":2'));
  assert.ok(counts.includes('"skipped":"ai_off"'));
});

test("summarizeBody は件数・固定語だけを返し、任意の文字列を通さない", () => {
  assert.deepEqual(summarizeBody("not json"), {});
  assert.deepEqual(summarizeBody("null"), {});
  const s = summarizeBody(JSON.stringify({ ok: false, failed: 1, skipped: "架空 太郎 mail@x", members: [1, 2, 3] }));
  assert.equal(s.ok, false);
  assert.equal(s.failed, 1);
  assert.equal(s.members, 3);
  assert.equal("skipped" in s, false);
  assert.ok(!JSON.stringify(s).includes("架空"));
});

test("待ち時間の上限は 200 秒（App Service の 230 秒未満）", () => {
  assert.equal(REQUEST_TIMEOUT_MS, 200_000);
  assert.ok(REQUEST_TIMEOUT_MS < 230_000);
});

// 予備（2 本目）の固定: 1 本目が成功した日は受け口が「作成済み」で返す（created 0・alreadyOrFull のみ）。
// 2 本目は成功扱いで、Teams へ送らず、エラーも出さない。
test("予備（4:43）が『作成済みのみ・作成 0』の 200 を受けたら、成功扱いで Teams 0 回・エラー 0 件", async () => {
  const body = JSON.stringify({ ok: true, members: 3, created: 0, alreadyOrFull: 3, failed: 0 });
  const h = harness({ fetchImpl: async () => fakeRes(200, body), attempt: 2 });
  const r = await h.run();
  assert.equal(r.outcome, "ok");
  assert.equal(h.cards.length, 0);
  assert.equal(h.errors.length, 0);
  assert.equal(h.fetchCalls.length, 1);
  assert.ok(h.logs.find((m) => m.includes("counts:")).includes('"created":0'));
});

// 1 本目の時刻が GitHub 版と同じ JST であること（GitHub 版の cron "M H * * *" と Azure 版の "0 M H * * *" が一致）。
test("1 本目の schedule は GitHub 版 sales-coach-draft.yml の cron と同じ時刻", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const yml = fs.readFileSync(path.join(__dirname, "../../.github/workflows/sales-coach-draft.yml"), "utf8");
  const js = fs.readFileSync(path.join(__dirname, "../src/functions/salesCoachDraft.js"), "utf8");
  const gh = yml.match(/cron:\s*"(\d+) (\d+) \* \* \*"/);
  const az = js.match(/app\.timer\("salesCoachDraft",\s*\{\s*schedule:\s*"0 (\d+) (\d+) \* \* \*"/);
  assert.ok(gh && az, "cron の行が読めない");
  assert.deepEqual([az[1], az[2]], [gh[1], gh[2]]);
});
