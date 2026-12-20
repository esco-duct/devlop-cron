"""Offline only. No launchd registration, credentials or GitHub access."""
import datetime as dt
import importlib.util
import json
from pathlib import Path
import plistlib
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("pair", ROOT / "scripts/plaud_pair.py")
pair = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(pair)
T = dt.datetime(2026, 12, 31, 8, 17, tzinfo=dt.timezone(dt.timedelta(hours=9)))
SLOT = "20261231-0817"


def history(*titles):
    rows = [dict(id=1000 + i, run_number=i, display_title=title, event="workflow_dispatch",
                 created_at=(T + dt.timedelta(minutes=i-2)).isoformat())
            for i, title in enumerate(["manual", *titles], 1)]
    rows[0]["created_at"] = (T - dt.timedelta(hours=2)).isoformat()
    return {"total_count":len(rows), "workflow_runs":rows[::-1]}


class Pair(unittest.TestCase):
    def test_plist(self):
        for role, offset in [("primary",0), ("backup",3)]:
            plist = plistlib.loads(pair.plist(role))
            self.assertEqual(plist["ProgramArguments"][-1], role)
            self.assertEqual([r["Hour"]*60 + r["Minute"] for r in plist["StartCalendarInterval"]],
                             list(range(497+offset, 1338+offset, 30)))
            self.assertFalse(plist.get("RunAtLoad"))

    def test_normal_two_hour_and_all_day_outage(self):
        for outage in [set(),set(range(8,12)),set(range(29))]:
            with tempfile.TemporaryDirectory() as folder:
                calls = []
                def send(cmd):
                    if cmd[1] == "api":
                        return json.dumps(history(*["plaud "+s for s in calls]))
                    if cmd[1] == "variable":
                        return "mac"
                    self.assertEqual(cmd[1:-1], ["workflow","run","sales-plaud-sync.yml","--repo",
                                                  "esco-duct/devlop-cron","--ref","main","-f"])
                    calls.append(cmd[-1].split("=")[1])
                accepted = []
                for n in range(29):
                    at = T + dt.timedelta(minutes=n*30)
                    slot = at.strftime("%Y%m%d-%H%M")
                    calls.clear()
                    for role, delay in [("primary",0),("backup",3)]:
                        if role == "primary" and n in outage:
                            continue
                        for _ in range(2):
                            pair.dispatch(role, at + dt.timedelta(minutes=delay), Path(folder)/role, send)
                    self.assertEqual(calls, [slot])
                    with patch.dict(globals(), T=at):
                        payload=history(*["plaud "+s for s in calls])
                        for i in reversed(range(len(calls))):
                            if pair.first(payload,slot,1002+i,2+i,at+dt.timedelta(minutes=4)):
                                accepted.append(slot)
                self.assertEqual(len(set(accepted)),29)
                self.assertEqual(len(accepted),29)

    def test_timeout_and_reboot(self):
        calls=[]
        def send(cmd):
            if cmd[1]=="variable":
                return "mac"
            calls.append(cmd[-1])
            raise subprocess.TimeoutExpired("fake",5)
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder)
            for offset in [0,1,10,2879,2880]:
                when=T+dt.timedelta(minutes=offset)
                try:
                    pair.dispatch("primary",when,root,send)
                except subprocess.TimeoutExpired:
                    pass
            self.assertEqual(calls,["slot="+SLOT,"slot=20270102-0817"])

    def test_disabled_and_late(self):
        with tempfile.TemporaryDirectory() as folder:
            for role in ("primary","backup"):
                for m in [-1,5,8,17,14*60+30,16*60]:
                    self.assertIsNone(pair.local_slot(role,T+dt.timedelta(minutes=m)))
                self.assertFalse(pair.dispatch(role,T+dt.timedelta(minutes=3 if role=="backup" else 0),
                                                Path(folder),lambda cmd: self.assertEqual(cmd[1],"variable")))

    def test_missing_history_fails_closed(self):
        data=history("plaud "+SLOT,"plaud "+SLOT)
        for bad in [{},dict(data,total_count=5),history("wrong"),dict(data,workflow_runs=data["workflow_runs"][::2]),
                    dict(data,workflow_runs=data["workflow_runs"][1:]),history("plaud "+SLOT)]:
            with self.assertRaises(ValueError):
                pair.first(bad,SLOT,1003,3,T+dt.timedelta(minutes=4))

    def test_stale_bad_and_future(self):
        for slot in ["20261230-0817","20261231-0847","20261231-0816","bad",SLOT+" "]:
            with self.assertRaises(ValueError):
                pair.first(history("plaud "+slot),slot,1002,2,T)
        with self.assertRaises(ValueError):
            pair.first(history("plaud "+SLOT),SLOT,1002,2,T+dt.timedelta(minutes=10))

    def test_workflow(self):
        yaml=(ROOT/".github/workflows/sales-plaud-sync.yml").read_text()
        self.assertIn("cancel-in-progress: false",yaml)
        self.assertIn("queue: max",yaml)
        self.assertNotIn("cancel-in-progress: true",yaml)
        self.assertIn("inputs.slot",yaml)
        self.assertIn("vars.SALES_PLAUD_DRIVER",yaml)
        self.assertIn("steps.guard.outputs.call == 'true'",yaml)
        self.assertIn("actions: read",yaml)
        self.assertNotIn("actions: write",yaml)
        self.assertIn("github.run_attempt == 1",yaml)
        self.assertEqual(yaml.count("- cron:"),3)

    def test_backup_history_unknown(self):
        def send(cmd):
            if cmd[1] == "variable":
                return "mac"
            self.assertEqual(cmd[1], "api")
            return "{}"
        with tempfile.TemporaryDirectory() as folder:
            with self.assertRaises(ValueError):
                pair.dispatch("backup", T + dt.timedelta(minutes=3), Path(folder), send)

    def test_lagged_reversed_duplicate_and_gap(self):
        data = history("plaud "+SLOT,"plaud "+SLOT)
        at = T + dt.timedelta(minutes=4)
        self.assertFalse(pair.first(data, SLOT, 1003, 3, at))
        self.assertTrue(pair.first(data, SLOT, 1002, 2, at))
        del data["workflow_runs"][1]
        data["total_count"] = 2
        with self.assertRaises(ValueError):
            pair.first(data, SLOT, 1003, 3, at)

    def test_schedule_runs_preserved_and_overlap_checked(self):
        data = history("Sales Plaud Sync", "plaud "+SLOT)
        data["workflow_runs"][1]["event"] = "schedule"
        self.assertFalse(pair.first(data, SLOT, 1003, 3, T+dt.timedelta(minutes=3)))
        self.assertTrue(pair.first(data, SLOT, 1002, 2, T))
        self.assertIsNone(pair.scheduled_slot(T - dt.timedelta(minutes=1)))

    def test_late_reboot_local(self):
        self.assertIsNone(pair.local_slot("primary",T+dt.timedelta(minutes=29)))
        self.assertEqual(pair.local_slot("primary",T+dt.timedelta(minutes=31)), "20261231-0847")
        self.assertEqual(pair.local_slot("backup",T+dt.timedelta(minutes=14*60+3)), "20261231-2217")
        self.assertIsNone(pair.local_slot("backup",T+dt.timedelta(minutes=14*60+5)))

    def test_dispatch_history_on_runner(self):
        import os
        class Clock(dt.datetime):
            @classmethod
            def now(cls, tz):
                return (T + dt.timedelta(minutes=3)).astimezone(tz)
        env = {"PLAUD_DRIVER":"mac", "PLAUD_SLOT":SLOT, "GITHUB_RUN_NUMBER":"2",
               "GITHUB_RUN_ID":"1002", "GITHUB_EVENT_NAME":"workflow_dispatch"}
        payload = history("plaud "+SLOT,"plaud "+SLOT)
        with patch.dict(os.environ,env,clear=True), patch.object(pair.dt,"datetime",Clock), \
                patch.object(pair,"gh",return_value=json.dumps(payload)) as api:
            self.assertTrue(pair.guard())
            os.environ.update(GITHUB_RUN_ID="1003",GITHUB_RUN_NUMBER="3")
            self.assertFalse(pair.guard())
            api.return_value = "{}"
            with self.assertRaises(ValueError):
                pair.guard()
            api.reset_mock()
            os.environ.update(PLAUD_DRIVER="")
            self.assertFalse(pair.guard())
            os.environ.update(PLAUD_SLOT="")
            self.assertTrue(pair.guard())
            os.environ.update(GITHUB_EVENT_NAME="schedule")
            self.assertTrue(pair.guard())
            api.assert_not_called()

    def test_simultaneous_local_tick(self):
        from concurrent.futures import ThreadPoolExecutor
        calls=[]
        def send(cmd):
            if cmd[1]=="variable":
                return "mac"
            calls.append(cmd[-1])
        with tempfile.TemporaryDirectory() as folder, ThreadPoolExecutor(2) as pool:
            outcomes = list(pool.map(lambda _: pair.dispatch("primary",T,Path(folder),send), range(2)))
            self.assertEqual(sorted(outcomes),[False,True])
            self.assertEqual(calls,["slot="+SLOT])

    def test_recovery_requires_proof_for_both_senders(self):
        for event in ("schedule", "workflow_dispatch"):
            for conclusion, step, attempt, recover in (
                ("skipped", None, 1, True),
                ("cancelled", "skipped", 1, True),
                ("failure", "skipped", 1, True),
                ("failure", "skipped", 2, False),
                ("skipped", None, 2, False),
                ("cancelled", "cancelled", 1, False),
                ("failure", "success", 1, False),
                ("failure", "failure", 1, False),
                ("failure", None, 1, False),
                ("success", "success", 1, False),
                (None, None, 1, False),
            ):
                with self.subTest(event=event, conclusion=conclusion, step=step, attempt=attempt):
                    data = history("plaud "+SLOT, "plaud "+SLOT)
                    earlier = data["workflow_runs"][1]
                    earlier.update(status="completed" if conclusion else "queued",
                                   event=event, conclusion=conclusion, run_attempt=attempt)
                    def send(cmd):
                        if cmd[1] == "variable":
                            return "mac"
                        if cmd[1] == "workflow":
                            return ""
                        if cmd[2] == pair.HISTORY:
                            return json.dumps({"total_count":2, "workflow_runs":data["workflow_runs"][1:]})
                        self.assertTrue(cmd[2].endswith("/1002/attempts/1/jobs"))
                        steps = [{"name":"Call sales Plaud sync endpoint", "conclusion":step,
                                  "status":"completed"}] if step else []
                        return json.dumps({"total_count":1, "jobs":[
                            {"run_id":1002,"run_attempt":1,"name":"sync","status":"completed","steps":steps}]})
                    now = T+dt.timedelta(minutes=3)
                    with tempfile.TemporaryDirectory() as folder:
                        self.assertEqual(pair.dispatch("backup", now, Path(folder), send), recover)
                    with patch.object(pair, "gh", send):
                        self.assertEqual(pair.first(data, SLOT, 1003, 3, now), recover)

    def test_recovered_run_cannot_hide_earlier_possible_delivery(self):
        data = history(*["plaud "+SLOT]*3)
        data["workflow_runs"][1].update(status="completed",conclusion="skipped",run_attempt=1)
        self.assertFalse(pair.first(data,SLOT,1004,4,T+dt.timedelta(minutes=3)))
