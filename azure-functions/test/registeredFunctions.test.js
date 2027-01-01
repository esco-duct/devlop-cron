// 登録される関数(package.json の main が読む src/functions/*.js)は、今の本番の 5 つだけ。
// salesAlerts と sansanSync は src/functions-off/ に置いてあり、読まれない(置く時は src/functions/ へ戻す)。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const base = path.join(__dirname, "..");

test("package.json の main は src/functions/*.js(functions-off は読まれない)", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(base, "package.json"), "utf8"));
  assert.equal(pkg.main, "src/functions/*.js");
  assert.ok(!/functions-off/.test(pkg.main));
});

test("登録される関数は、今の本番の 5 つだけ", () => {
  const dir = path.join(base, "src/functions");
  const names = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".js"))) {
    const js = fs.readFileSync(path.join(dir, f), "utf8");
    for (const m of js.matchAll(/app\.(?:timer|http|storageQueue|serviceBusQueue|eventGrid|eventHub|cosmosDB|storageBlob|generic)\(\s*"([^"]+)"/g)) names.push(m[1]);
  }
  assert.deepEqual(names.sort(), ["renewSubscriptions", "salesCoachDraft", "salesCoachDraftBackup", "uptimeCheck", "urgentEscalationRemind"]);
});

test("salesAlerts と sansanSync は src/functions の外にあり、読まれない", () => {
  for (const f of ["salesAlerts.js", "sansanSync.js"]) {
    assert.ok(!fs.existsSync(path.join(base, "src/functions", f)), `${f} が src/functions に在る`);
    assert.ok(fs.existsSync(path.join(base, "src/functions-off", f)), `${f} が functions-off に無い`);
  }
});
