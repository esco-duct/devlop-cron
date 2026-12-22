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
SECRET = "TEST_BEARER_SECRET_DO_NOT_LOG"
# Scripts that already validate or select fields themselves (own tests or fixed enum/number fields),
# or that do not call a portal job endpoint.
OWN_FILTER = {
    "access-log-prune.yml", "cashflow-autofill.yml", "crm-alerts.yml", "genba-intake-retention.yml",
    "sales-alerts.yml", "sf-archive-import.yml", "uptime-check.yml", "db-weekly-dump.yml",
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
        for canary in CANARIES + [SECRET, "@"]:
            self.assertNotIn(canary, output)

    def test_no_workflow_prints_a_response_file(self):
        for path in sorted(WORKFLOWS.glob("*.yml")):
            with self.subTest(workflow=path.name):
                source = path.read_text(encoding="utf-8")
                self.assertNotRegex(source, r"(?m)^\s*(?:cat|head|tail|less|tee)\b[^\n]*/tmp/")
                self.assertNotIn("upload-artifact", source)
                self.assertNotIn("GITHUB_STEP_SUMMARY", source)
                for call in re.findall(r"curl (?:[^\n]*\\\n)*[^\n]*", source):
                    if "Authorization: Bearer" in call:
                        self.assertRegex(call, r"\s-o\s", "the response must go to a file")

    def test_strings_in_the_response_never_reach_the_log(self):
        cases = []
        for name in targets():
            keys = object_keys(portal_script(name))
            leaf = {k: CANARIES[i % len(CANARIES)] for i, k in enumerate(keys)}
            nested = {k: dict(leaf) for k in keys}
            lists = {k: [dict(leaf), *CANARIES] for k in keys}
            deep = {k: {j: [dict(leaf), *CANARIES] for j in keys} for k in keys}
            bodies = [json.dumps(b, ensure_ascii=False) for b in
                      (leaf, nested, lists, deep, {c: 1 for c in CANARIES}, CANARIES)]
            bodies += ["<html>" + CANARIES[0] + "</html>", CANARIES[1], '{"error":"' + CANARIES[0], ""]
            for status in ("200", "500"):
                cases += [(name, body, status) for body in bodies]
        with ThreadPoolExecutor(8) as pool:
            results = list(pool.map(lambda case: self.run_script(*case), cases))
        for (name, body, status), (result, output) in zip(cases, results):
            with self.subTest(workflow=name, status=status, body=body[:40]):
                self.assert_clean(output)
                if status == "500":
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
            {**row, "status": "sent"}, {**row, "status": "sent"}, {**row, "status": "failed", "reason": CANARIES[3]}]})
        self.assertEqual(got, {"ok": True, "resultCount": 3, "sent": 2, "notSent": 1})

    def test_states_needed_for_troubleshooting_stay(self):
        _, got = self.summary("cron-watchdog.yml", {"ok": True, "checked": 40, "stale": ["crm/email"], "stuck": []})
        self.assertEqual((got["stale"], got["stuck"]), (["crm/email"], []))
        _, got = self.summary("nippo-submission-status.yml", {"ok": True, "skipped": "weekend"})
        self.assertEqual(got["skipped"], "weekend")


if __name__ == "__main__":
    unittest.main()
