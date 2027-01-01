// Sansan 名刺取り込みの起動（src/lib/sansanSyncCore.js）の試験。外への通信・時計はすべて差し替える。
// 実行: node --test test/sansanSync.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { runSansanSync, parseBody, SANSAN_SYNC_URL, REQUEST_TIMEOUT_MS, TOTAL_TIMEOUT_MS, MAX_CALLS } = require("../src/lib/sansanSyncCore");

// 外への通信を塞ぐ: この試験の間、本物の fetch は呼ぶと必ず落ちる。口は偽物（引数）だけを使う。
const blockedCalls = [];
globalThis.fetch = async (u) => {
  blockedCalls.push(String(u));
  throw new Error("external fetch is blocked in tests");
};

const SECRET = "test-secret-value";
const HOOK = "https://example.invalid/hook";
const ENV_OK = { CRON_SECRET: SECRET, MONITORING_TEAMS_WEBHOOK_URL: HOOK };
// 試験用の架空の応答。ログ・投稿に出てはいけない目印の文字を含める。
const MARK = "目印ゼロ号";
const okBody = (extra = {}) => JSON.stringify({ ok: true, configured: true, done: true, pages: 1, total: 3, created: 2, updated: 1, personName: MARK, mail: "fake@example.invalid", ...extra });
const pageBody = (token, offset) => JSON.stringify({ ok: true, configured: true, done: false, pages: 1, total: 100, created: 1, updated: 0, nextPageToken: token, nextPageOffset: offset, personName: MARK });

function fakeRes(status, text) {
  return { status, text: async () => text };
}
function abortOnSignal(init) {
  return new Promise((_, reject) => {
    init.signal.addEventListener("abort", () => {
      const e = new Error("aborted");
      e.name = "AbortError";
      reject(e);
    });
  });
}

function harness({ fetchImpl, env = ENV_OK, ...opts } = {}) {
  const logs = [];
  const errors = [];
  const cards = [];
  const fetchCalls = [];
  const wrapped = async (url, init) => {
    fetchCalls.push({ url, init });
    return fetchImpl(url, init, fetchCalls.length);
  };
  const run = () =>
    runSansanSync({
      env,
      fetchImpl: wrapped,
      postCard: async (url, card) => {
        cards.push({ url, card });
        return 200;
      },
      log: (m) => logs.push(m),
      error: (m) => errors.push(m),
      ...opts,
    });
  return { run, logs, errors, cards, fetchCalls };
}
const everything = (h) => [...h.logs, ...h.errors, JSON.stringify(h.cards.map((c) => c.card))].join("\n");

test("200 かつ done:true は 1 回だけ呼び、Teams へは送らない", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(200, okBody()) });
  const r = await h.run();
  assert.equal(r.outcome, "ok");
  assert.equal(r.calls, 1);
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.cards.length, 0);
  assert.equal(h.errors.length, 0);
  assert.ok(h.logs.some((m) => m.includes("completed")));
});

test("要求の形: GET・正しい URL・Bearer・窓は約 30 時間", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(200, okBody()), now: () => Date.UTC(2026, 11, 30, 21, 20, 0, 123) });
  await h.run();
  const c = h.fetchCalls[0];
  assert.equal(SANSAN_SYNC_URL, "https://portal.esco-duct.com/api/crm/sansan-sync");
  assert.ok(c.url.startsWith(`${SANSAN_SYNC_URL}?`));
  assert.equal(c.init.method, "GET");
  assert.equal(c.init.headers.Authorization, `Bearer ${SECRET}`);
  const q = new URL(c.url).searchParams;
  assert.equal(q.get("until"), "2026-12-30T21:20:00Z");
  assert.equal(q.get("since"), "2026-12-29T15:20:00Z");
});

test("done:false は nextPageToken と nextPageOffset を付けて続けて呼ぶ（窓は同じ）", async () => {
  const bodies = [pageBody("tokA_1", 40), pageBody("tokB_2", 0), okBody()];
  const h = harness({ fetchImpl: async (u, i, n) => fakeRes(200, bodies[n - 1]) });
  const r = await h.run();
  assert.equal(r.outcome, "ok");
  assert.equal(r.calls, 3);
  const q2 = new URL(h.fetchCalls[1].url).searchParams;
  assert.equal(q2.get("pageToken"), "tokA_1");
  assert.equal(q2.get("pageOffset"), "40");
  const q3 = new URL(h.fetchCalls[2].url).searchParams;
  assert.equal(q3.get("pageToken"), "tokB_2");
  assert.equal(q3.get("pageOffset"), null);
  const q1 = new URL(h.fetchCalls[0].url).searchParams;
  assert.equal(q2.get("since"), q1.get("since"));
  assert.equal(q3.get("until"), q1.get("until"));
  assert.equal(h.cards.length, 0);
});

test("窓（since/until）は起動時に 1 回だけ決める: 呼び出しのたびに進む時計でも全呼び出しで同じ", async () => {
  let t = Date.UTC(2026, 11, 30, 21, 20, 0);
  const bodies = [pageBody("tokA_1", 1), pageBody("tokB_2", 2), pageBody("tokC_3", 3), okBody()];
  const h = harness({
    now: () => (t += 7_000),
    fetchImpl: async (u, i, n) => fakeRes(200, bodies[n - 1]),
  });
  const r = await h.run();
  assert.equal(r.outcome, "ok");
  assert.equal(h.fetchCalls.length, 4);
  const qs = h.fetchCalls.map((c) => new URL(c.url).searchParams);
  assert.equal(new Set(qs.map((q) => q.get("since"))).size, 1);
  assert.equal(new Set(qs.map((q) => q.get("until"))).size, 1);
});

test("done:false が続くと 5 回で打ち切り、失敗として Teams へ 1 回", async () => {
  const h = harness({ fetchImpl: async (u, i, n) => fakeRes(200, pageBody(`tok${n}`, n)) });
  const r = await h.run();
  assert.equal(MAX_CALLS, 5);
  assert.equal(r.outcome, "too_many_pages");
  assert.equal(h.fetchCalls.length, 5);
  assert.equal(h.cards.length, 1);
  assert.equal(h.errors.length, 1);
});

test("done:false なのに続きの記号が無ければ続けず失敗", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(200, JSON.stringify({ ok: true, done: false })) });
  const r = await h.run();
  assert.equal(r.outcome, "app_error");
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.cards.length, 1);
});

test("CRON_SECRET が無いと要求を送らず、error で記録し、Teams へ 1 回（値は出さない）", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(200, okBody()), env: { MONITORING_TEAMS_WEBHOOK_URL: HOOK } });
  const r = await h.run();
  assert.equal(r.outcome, "no_secret");
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(h.errors.length, 1);
  assert.equal(h.cards.length, 1);
  assert.ok(h.cards[0].card.body.includes("CRON_SECRET"));
  assert.ok(!everything(h).includes(HOOK));
});

test("CRON_SECRET も Webhook も無い時は要求なし・error 記録のみ・投稿なし", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(200, okBody()), env: {} });
  const r = await h.run();
  assert.equal(r.outcome, "no_secret");
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(h.errors.length, 1);
  assert.equal(h.cards.length, 0);
});

test("200 でも本文が読めない・ok の欄が無い・ok が true でないなら失敗として Teams へ 1 回ずつ", async () => {
  for (const body of ["<html>gateway</html>", "", "{}", JSON.stringify({ done: true }), JSON.stringify({ ok: "yes", done: true })]) {
    const h = harness({ fetchImpl: async () => fakeRes(200, body) });
    const r = await h.run();
    assert.equal(r.outcome, "app_error", `body=${JSON.stringify(body)}`);
    assert.equal(h.cards.length, 1);
    assert.ok(!h.logs.some((m) => m.includes("completed")));
  }
});

test("1 回の上限で時間切れ: 失敗として Teams へ 1 回（文言は時間切れ）", async () => {
  const h = harness({ fetchImpl: (u, i) => abortOnSignal(i), requestTimeoutMs: 20 });
  const r = await h.run();
  assert.equal(r.outcome, "timeout");
  assert.equal(h.cards.length, 1);
  assert.equal(h.cards[0].url, HOOK);
  assert.ok(h.cards[0].card.body.includes("時間切れ"));
});

test("502 は失敗として Teams へちょうど 1 回", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(502, JSON.stringify({ ok: false, error: MARK })) });
  const r = await h.run();
  assert.equal(r.outcome, "http_error");
  assert.equal(r.status, 502);
  assert.equal(h.cards.length, 1);
  assert.ok(h.cards[0].card.body.includes("HTTP 502"));
});

test("200 でも ok:false は失敗として Teams へ 1 回", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(200, JSON.stringify({ ok: false, configured: true, done: true })) });
  const r = await h.run();
  assert.equal(r.outcome, "app_error");
  assert.equal(h.cards.length, 1);
});

test("通信失敗は Teams へ 1 回、例外の本文は出さない", async () => {
  const h = harness({
    fetchImpl: async () => {
      throw new TypeError("secret internal detail https://portal.esco-duct.com/x?token=abc");
    },
  });
  const r = await h.run();
  assert.equal(r.outcome, "network");
  assert.equal(h.cards.length, 1);
  assert.ok(h.cards[0].card.body.includes("通信失敗"));
  assert.ok(!everything(h).includes("token=abc"));
  assert.ok(!everything(h).includes("internal detail"));
});

test("Webhook 未設定なら通知を飛ばして記録だけ", async () => {
  const h = harness({ fetchImpl: async () => fakeRes(502, "{}"), env: { CRON_SECRET: SECRET } });
  const r = await h.run();
  assert.equal(r.outcome, "http_error");
  assert.equal(h.cards.length, 0);
  assert.equal(h.errors.length, 1);
});

test("応答の本文・名刺の内容・トークン・Webhook の値はログにも Teams にも出ない", async () => {
  const bodies = [pageBody("tokSecretXyz", 7), JSON.stringify({ ok: false, personName: MARK, mail: "fake@example.invalid", detail: MARK })];
  const h = harness({ fetchImpl: async (u, i, n) => fakeRes(n === 1 ? 200 : 502, bodies[n - 1]) });
  await h.run();
  const all = everything(h);
  assert.ok(!all.includes(MARK));
  assert.ok(!all.includes("fake@example.invalid"));
  assert.ok(!all.includes("tokSecretXyz"));
  assert.ok(!all.includes(SECRET));
  assert.ok(!all.includes(HOOK));
  assert.ok(h.logs.some((m) => m.includes('"created":1')));
});

// --- 1 回の実行の全体の上限（200 秒）---

test("全体の上限は 200 秒・1 回の上限は 120 秒（続き 5 回で 600 秒に伸びない）", () => {
  assert.equal(TOTAL_TIMEOUT_MS, 200_000);
  assert.equal(REQUEST_TIMEOUT_MS, 120_000);
  assert.ok(TOTAL_TIMEOUT_MS < MAX_CALLS * REQUEST_TIMEOUT_MS);
});

test("全体の上限: 続きの呼び出しの途中で 200 秒を超えたら、次を呼ばず失敗として Teams へ 1 回", async () => {
  // 偽の時計: 呼び出しごとに 90 秒進む。3 回目の開始時点で 180 秒、4 回目の前に 270 秒で上限を超える。
  let t = 1_000_000;
  const h = harness({
    now: () => t,
    fetchImpl: async (u, i, n) => {
      t += 90_000;
      return fakeRes(200, pageBody(`tok${n}`, n));
    },
  });
  const r = await h.run();
  assert.equal(r.outcome, "total_timeout");
  assert.equal(h.fetchCalls.length, 3); // 0s, 90s, 180s で 3 回。270s では呼ばない
  assert.equal(h.cards.length, 1);
  assert.ok(h.cards[0].card.body.includes("200 秒"));
});

test("全体の上限: 残りが 1 回の上限より短い時は、残りで打ち切る（待ち上限は残り時間）", async () => {
  let t = 5_000;
  const h = harness({
    now: () => t,
    totalTimeoutMs: 50,
    requestTimeoutMs: 10_000, // 1 回の上限は長いが、全体の 50 ミリ秒で切れるはず
    fetchImpl: (u, i) => {
      // 時計も進めておく（実時間の abort 後に残り 0 以下と判定させる）
      t += 60;
      return abortOnSignal(i);
    },
  });
  const started = Date.now();
  const r = await h.run();
  assert.ok(Date.now() - started < 2000, "全体の上限で切れず長く待った");
  assert.equal(r.outcome, "total_timeout");
  assert.equal(h.cards.length, 1);
});

test("parseBody は件数・真偽・固定形のトークンだけを返し、任意の文字列を通さない", () => {
  assert.deepEqual(parseBody("not json").counts, {});
  assert.deepEqual(parseBody("null").counts, {});
  const s = parseBody(JSON.stringify({ ok: false, total: 5, created: [1, 2], error: MARK, nextPageToken: "架空 太郎 mail@x", nextPageOffset: -3 }));
  assert.equal(s.counts.ok, false);
  assert.equal(s.counts.total, 5);
  assert.equal(s.counts.created, 2);
  assert.equal("error" in s.counts, false);
  assert.equal(s.nextPageToken, null);
  assert.equal(s.nextPageOffset, null);
});

// 時刻が GitHub 版と同じ JST（GitHub 版の cron "M H * * *" と Azure 版の "0 M H * * *" が一致）。
test("schedule は GitHub 版 sansan-sync.yml の cron と同じ時刻・起動時実行なし", () => {
  const yml = fs.readFileSync(path.join(__dirname, "../../.github/workflows/sansan-sync.yml"), "utf8");
  const js = fs.readFileSync(path.join(__dirname, "../src/functions-off/sansanSync.js"), "utf8");
  const gh = yml.match(/cron:\s*"(\d+) (\d+) \* \* \*"/);
  const az = js.match(/app\.timer\("sansanSync",\s*\{\s*schedule:\s*"0 (\d+) (\d+) \* \* \*"/);
  assert.ok(gh && az, "cron の行が読めない");
  assert.deepEqual([az[1], az[2]], [gh[1], gh[2]]);
  assert.match(js, /runOnStartup:\s*false/);
});

// 外への通信が塞がれている事と、試験の間に本物の fetch が一度も呼ばれなかった事を確かめる（最後に流れる）。
test("外への通信は塞がれていて、試験中に本物の fetch は 0 回", async () => {
  await assert.rejects(() => globalThis.fetch("https://portal.esco-duct.com/api/crm/sansan-sync"), /blocked/);
  blockedCalls.pop(); // 上の確認の 1 回分を除く
  assert.deepEqual(blockedCalls, []);
});
