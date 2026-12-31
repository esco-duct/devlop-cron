"""Workflow logs are public: print counts and states only, never the response body.

Runs each workflow's actual shell against a fake curl; never calls production.

Run: python -m unittest discover -s tests -v
"""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import textwrap
import unittest


WORKFLOWS = Path(__file__).resolve().parents[1] / ".github/workflows"
# Made-up values only. Every string in a fake response is one of these.
CANARIES = ["見本 太郎", "sample.taro@example.invalid", "Sample Taro (架空建設)", "SELECT * FROM sample"]
# One plain word, like a romanized name or an id. Only the fixed state fields below may print such a value.
WORD = "TaroSample"
STATE_FIELDS = {"skipped", "reason", "stopped", "mode", "stale", "stuck", "failed", "failedKinds", "failedRuleKeys", "id",
                "nextPageToken"}  # opaque token needed to resume a manual Sansan run
SECRET = "TEST_BEARER_SECRET_DO_NOT_LOG"
# Scripts that already validate or select fields themselves (own tests or fixed enum/number fields),
# or that do not call a portal job endpoint.
OWN_FILTER = {
    "access-log-prune.yml", "cashflow-autofill.yml", "crm-alerts.yml", "genba-intake-retention.yml",
    "sales-alerts.yml", "sf-archive-import.yml", "uptime-check.yml", "db-weekly-dump.yml",
    # The two restore-drill workflows do not call the portal. Their public-log guard is the test below
    # (RestoreDrillOwnGuardTest) plus tests/restore-drill/ (static check, leak group, leak-direct step).
    "db-restore-drill.yml", "db-restore-drill-test.yml",
}
FAKE_CURL = '''\
#!/usr/bin/env python3
import os, pathlib, sys
args = sys.argv[1:]
status = os.environ["MOCK_STATUS"]
fail = any(a == "-f" for a in args) and int(status) >= 400
if not fail:
    body = pathlib.Path(__file__).with_name("body.txt").read_text()
    if "-o" in args:
        pathlib.Path(args[args.index("-o") + 1]).write_text(body)
    else:
        print(body)
if "-w" in args:
    print(args[args.index("-w") + 1].replace("%{http_code}", status).replace("\\\\n", "\\n"), end="")
if fail:
    print("curl: (22) The requested URL returned error: " + status, file=sys.stderr)
    sys.exit(22)
'''


def portal_script(name):
    """Return the shell block that calls the portal, exactly as written in the workflow."""
    source = (WORKFLOWS / name).read_text(encoding="utf-8")
    blocks = re.findall(r"^( +)run: \|\n((?:\1 +.*\n|[ \t]*\n)+)", source, re.M)
    scripts = [textwrap.dedent(body) for _, body in blocks if "portal.esco-duct.com/api/" in body]
    assert len(scripts) == 1, (name, len(scripts))
    return re.sub(r"\$\{\{\s*secrets\.\w+\s*\}\}", SECRET, scripts[0])


def targets():
    return sorted(p.name for p in WORKFLOWS.glob("*.yml") if p.name not in OWN_FILTER)


def object_keys(script):
    """Names the summary reads, so that the fake response really fills each of them."""
    return sorted(set(re.findall(r"\.([A-Za-z][A-Za-z0-9]*)", script)) | {"error", "message", "results", "name"})


class RestoreDrillOwnGuardTest(unittest.TestCase):
    """The restore-drill workflows are excluded from the portal-response test above, so keep their own guard here.

    They must never call the portal or curl, and the tests that watch their public log must stay wired in.
    The real guards (marker search of the whole run log, no table names / row contents / error text) live in
    tests/restore-drill/ and run only in db-restore-drill-test.yml on made-up data.
    """
    NAMES = ("db-restore-drill.yml", "db-restore-drill-test.yml")

    def test_no_portal_call_and_no_raw_response_printing(self):
        for name in self.NAMES:
            text = (WORKFLOWS / name).read_text(encoding="utf-8")
            code = "\n".join(l for l in text.splitlines() if not l.lstrip().startswith("#"))
            self.assertNotIn("portal.esco-duct.com", code, name)
            self.assertNotIn("curl http", code, name)
            self.assertNotRegex(code, r"(?m)^\s*(cat|tail|head)\s+[^|]*(\.err|\.log|\.out|server\.log)", name)

    def test_own_guards_stay_wired(self):
        restore = WORKFLOWS.parent.parent / "tests" / "restore-drill"
        static = (restore / "test_static.py").read_text(encoding="utf-8")
        for name in self.NAMES:
            self.assertIn(name, static, name)  # the static check reads both workflows
        test_wf = (WORKFLOWS / "db-restore-drill-test.yml").read_text(encoding="utf-8")
        self.assertIn("tests/restore-drill/run-all.sh", test_wf)  # leak group
        self.assertIn("tests/restore-drill/leak-direct.sh", test_wf)  # marker run, output shown as is
        self.assertTrue((restore / "leak-direct.sh").exists())


class PublicLogSummaryTest(unittest.TestCase):
    def run_script(self, name, body, status="200"):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            curl = root / "curl"
            curl.write_text(FAKE_CURL)
            curl.chmod(0o755)
            (root / "body.txt").write_text(body, encoding="utf-8")
            script = portal_script(name).replace("/tmp/", f"{tmp}/")
            env = dict(os.environ, PATH=f"{tmp}:{os.environ['PATH']}", CRON_SECRET=SECRET,
                       MOCK_STATUS=status, TAKE_IN="", SINCE_IN="", UNTIL_IN="",
                       TOKEN_IN="", ONLY_IN="", DAYS_IN="", DRY_RUN_IN="")
            # GitHub's default shell for `run` is `bash -e`.
            result = subprocess.run(["bash", "--noprofile", "--norc", "-e", "-c", script],
                                    env=env, text=True, capture_output=True, timeout=30)
        return result, result.stdout + result.stderr

    def assert_clean(self, output):
        for canary in CANARIES + [WORD, SECRET, "@"]:
            self.assertNotIn(canary, output)

    def test_no_workflow_prints_a_response_file(self):
        for path in sorted(WORKFLOWS.glob("*.yml")):
            with self.subTest(workflow=path.name):
                source = path.read_text(encoding="utf-8")
                self.assertNotRegex(source, r"\b(?:cat|head|tail|less|tee|sed|awk|base64)\b[^\n]*(?:/tmp/|BODY_FILE)")
                self.assertNotRegex(source, r"\bjq(?: -\w+)* '?\.'? ")
                self.assertNotIn("upload-artifact", source)
                self.assertNotIn("GITHUB_STEP_SUMMARY", source)
                for call in re.findall(r"curl (?:[^\n]*\\\n)*[^\n]*", source):
                    if "Authorization: Bearer" in call:
                        self.assertRegex(call, r"\s-o\s", "the response must go to a file")

    def test_strings_in_the_response_never_reach_the_log(self):
        cases = []
        for name in targets():
            keys = object_keys(portal_script(name))
            leaf = {k: CANARIES[i % len(CANARIES)] if k in STATE_FIELDS else WORD for i, k in enumerate(keys)}
            prose = {k: CANARIES[i % len(CANARIES)] for i, k in enumerate(keys)}
            nested = {k: dict(prose if k in STATE_FIELDS else leaf) for k in keys}
            lists = {k: [dict(leaf), *CANARIES] for k in keys}
            deep = {k: {j: [dict(leaf), *CANARIES] for j in keys} for k in keys}
            bodies = [json.dumps(b, ensure_ascii=False) for b in
                      (leaf, prose, nested, lists, deep, {c: 1 for c in CANARIES}, CANARIES)]
            bodies += ["<html>" + CANARIES[0] + "</html>", CANARIES[1], '{"error":"' + CANARIES[0], ""]
            cases += [(name, body, "200") for body in bodies]
            for status in ("401", "404", "500", "502", "503"):
                cases += [(name, body, status) for body in (bodies[0], bodies[3], bodies[-4])]
        with ThreadPoolExecutor(8) as pool:
            results = list(pool.map(lambda case: self.run_script(*case), cases))
        for (name, body, status), (result, output) in zip(cases, results):
            with self.subTest(workflow=name, status=status, body=body[:40]):
                self.assert_clean(output)
                if status != "200":
                    self.assertNotEqual(result.returncode, 0, "failure notice depends on this")

    def test_success_still_succeeds_and_prints_a_summary(self):
        for name in targets():
            with self.subTest(workflow=name):
                body = {"ok": True, "next": None, "errors": [], "results": [], "renewed": 1, "notified": 2,
                        "sent": 1, "companies": 1, "channels": 1, "users": 1, "apply": True}
                result, output = self.run_script(name, json.dumps(body))
                self.assertEqual(result.returncode, 0, output)
                self.assertRegex(output, r'(?m)^\{"\w+":')
                self.assertNotIn("jq: ", output)

    def test_only_reviewed_fields_are_selected(self):
        for name in targets():
            with self.subTest(workflow=name):
                script = portal_script(name)
                states = set(re.findall(r"([A-Za-z]\w*)(?:\[\])?\??(?:\[\]\?)? \| c\b", script))
                self.assertLessEqual(states, STATE_FIELDS)
                self.assertNotRegex(script, r"\.\w*(?:[aA]mount|[pP]rice|[nN]ame|[eE]mail(?!\.)|[mM]ailbox(?!es))\b(?! \| n)")
                self.assertNotRegex(script, r"\.\w*(?:[aA]mount|[pP]rice)\b")

    def test_workflows_with_their_own_filter_keep_their_field_list(self):
        fixed = {
            "crm-alerts.yml": ("jq -c '{ok, posted, preview, counts}'", 1),
            "sales-alerts.yml": ("jq -c '{ok,kind,dryRun,planned,created,failed,approverCount,recipients,sent,noChannel}'", 3),
            "sf-archive-import.yml": ("jq -c '{ok, partial, hasMore, elapsedMs, results: [(.results // [])[] | "
                                      "{kind, ok, pages, fetched, upserted, caughtUp, hasMore}]}'", 1),
        }
        for name, (text, count) in fixed.items():
            with self.subTest(workflow=name):
                source = (WORKFLOWS / name).read_text(encoding="utf-8")
                self.assertEqual((source.count(text), len(re.findall(r"jq -c '\{", source))), (count, count))

    def test_failure_reasons_stay_visible(self):
        cases = [
            ("sales-mail-capture.yml", {"ok": True, "skipped": True, "reason": "not_configured"}, "200", "reason", "not_configured"),
            ("erp-spot-intake.yml", {"channels": 1, "parse": {"skipped": True, "reason": "disabled"}}, "200", "parseReason", "disabled"),
            ("erp-spot-intake.yml", {"channels": 1, "parse": {"error": True}}, "503", "parseError", True),
            ("crm-email.yml", {"ok": False, "processed": 0, "failed": 0, "errors": 2}, "502", "errors", 2),
            ("crm-inbound-email.yml", {"ok": False, "errors": 0, "failures": 2}, "503", "failures", 2),
        ]
        for name, body, status, key, expected in cases:
            with self.subTest(workflow=name, key=key):
                result, got = self.summary(name, body, status)
                self.assertEqual((got[key], result.returncode != 0), (expected, status != "200"))

    def test_sales_refresh_stops_when_the_next_step_is_unreadable(self):
        result, _ = self.run_script("sales-refresh.yml", json.dumps({"ok": True, "next": {"step": "x"}}))
        self.assertNotEqual(result.returncode, 0)

    def summary(self, name, body, status="200"):
        result, output = self.run_script(name, json.dumps(body, ensure_ascii=False), status)
        self.assert_clean(output)
        return result, json.loads(re.search(r"(?m)^\{.*\}$", output)[0])

    def test_hyoka_counts(self):
        person = {"recipientName": CANARIES[0], "recipientEmail": CANARIES[1],
                  "subjects": [{"employeeId": "e_sample", "name": CANARIES[0]}]}
        result, got = self.summary("hyoka-reminders.yml", {
            "notified": [person, person], "excluded": [], "checked": {"activeEmployees": 9}, "teams": True,
            "dm": {"sent": 2, "failed": 0}, "email": {"sent": 1}, "failed": {"teamsUndelivered": 0},
            "dryRun": False, "sync": {"added": 0, "reactivationSkipped": [CANARIES[1]]}})
        self.assertEqual(result.returncode, 0)
        self.assertEqual((got["notified"], got["dmSent"], got["emailSent"]), (2, 2, 1))
        self.assertEqual((got["syncReactivationSkipped"], got["syncError"]), (1, False))

    def test_cad_counts(self):
        _, got = self.summary("cad-import-sync.yml", {
            "apply": True, "listName": CANARIES[2], "created": 4,
            "skipped": [{"itemId": "1", "reason": CANARIES[0]}],
            "unmatchedDrafters": [{"name": CANARIES[0], "count": 7}], "warnings": []})
        self.assertEqual((got["created"], got["skipped"], got["unmatchedDrafters"], got["warnings"]), (4, 1, 1, 0))

    def test_outlook_counts(self):
        body = {"ok": True, "users": 5, "fetched": 8, "upserted": 8,
                "errors": [{"user": CANARIES[1], "error": CANARIES[1]}]}
        result, got = self.summary("outlook-sync.yml", body)
        self.assertEqual((result.returncode, got["users"], got["errors"]), (0, 5, 1))
        result, got = self.summary("outlook-sync.yml", {**body, "ok": False}, "502")
        self.assertEqual((result.returncode, got["ok"], got["errors"]), (1, False, 1))

    def test_kpi_counts(self):
        month = {"matched": 3, "upserted": 6, "unmatchedEmails": [CANARIES[1]], "failedKinds": ["visit"]}
        _, got = self.summary("action-plan-kpi-sync.yml", {"ok": True, "results": [month, month]})
        self.assertEqual(got, {"ok": True, "months": 2, "matched": 6, "upserted": 12, "unmatched": 2,
                               "failedKinds": ["visit", "visit"]})

    def test_nippo_counts(self):
        row = {"userName": CANARIES[0], "formName": CANARIES[2], "channel": "teams"}
        _, got = self.summary("nippo-dispatch.yml", {"ok": True, "resultCount": 3, "results": [
            {**row, "status": "sent"}, {**row, "status": "sent"}, {**row, "status": "queued", "reason": CANARIES[3]}]})
        self.assertEqual(got, {"ok": True, "resultCount": 3, "sent": 2, "skipped": 0, "queued": 1})

    def test_states_needed_for_troubleshooting_stay(self):
        _, got = self.summary("cron-watchdog.yml", {"ok": True, "checked": 40, "stale": ["crm/email"], "stuck": []})
        self.assertEqual((got["stale"], got["stuck"]), (["crm/email"], []))
        _, got = self.summary("nippo-submission-status.yml", {"ok": True, "skipped": "weekend"})
        self.assertEqual(got["skipped"], "weekend")


if __name__ == "__main__":
    unittest.main()
