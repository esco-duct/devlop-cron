"""Optional paired dispatch for sales-plaud-sync.yml (standard library only).

Use "python3 scripts/plaud_pair.py plist primary" or "... plist backup" on
the respective JST hosts to print a launchd plist. No registration is done.
The workflow and both senders require SALES_PLAUD_DRIVER=mac for paired
dispatch. Keep the existing GitHub schedule and manual controls available.
"""
import datetime as dt
import json
import os
from pathlib import Path
import plistlib
import subprocess
import sys

REPO = "esco-duct/devlop-cron"
WORKFLOW = "sales-plaud-sync.yml"
JST = dt.timezone(dt.timedelta(hours=9))
TIMES = range(8*60+17, 22*60+18, 30)
OFFSET = {"primary": 0, "backup": 3}
HISTORY = f"repos/{REPO}/actions/workflows/{WORKFLOW}/runs?per_page=100"
FORMAT = "%Y%m%d-%H%M"


def plist(role):
    offset = OFFSET[role]
    return plistlib.dumps({
        "Label": "com.esco-duct.plaud." + role,
        "ProgramArguments": [sys.executable, str(Path(__file__).resolve()), role],
        "EnvironmentVariables": {"PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"},
        "StartCalendarInterval": [
            {"Hour": (m+offset)//60, "Minute": (m+offset)%60} for m in TIMES
        ],
    })


def local_slot(role, now):
    local = now.astimezone(JST)
    minute = local.hour*60 + local.minute
    for m in TIMES:
        if m + OFFSET[role] <= minute < m + 5:
            return local.replace(hour=m//60, minute=m%60).strftime(FORMAT)
    return None


def scheduled_slot(when):
    return local_slot("primary", when)


def gh(args):
    return subprocess.run(args, timeout=20, capture_output=True, text=True,
                          check=True).stdout.strip()


def runs(payload):
    rows = payload.get("workflow_runs")
    count = payload.get("total_count")
    if not isinstance(rows, list) or not isinstance(count, int) or len(rows) != min(count,100):
        raise ValueError("Incomplete workflow history")
    by_number = {}
    for row in rows:
        if (not isinstance(row.get("id"), int) or not isinstance(row.get("run_number"), int)
                or not row.get("display_title") or not row.get("event") or not row.get("created_at")):
            raise ValueError("Missing run metadata")
        by_number[row["run_number"]] = row
    if len(by_number) != len(rows):
        raise ValueError("Duplicate run numbers")
    return by_number


def created(row):
    stamp = dt.datetime.fromisoformat(row["created_at"].replace("Z", "+00:00"))
    if stamp.tzinfo is None:
        raise ValueError("Invalid run timestamp")
    return stamp


def matches(row, slot):
    if row["event"] == "schedule":
        return scheduled_slot(created(row)) == slot
    return row["event"] == "workflow_dispatch" and row["display_title"] == "plaud " + slot


def unsent(row, query):
    """A missing response is not proof that the portal never received a call."""
    if row.get("run_attempt") != 1 or row.get("status") != "completed":
        return False
    if row.get("conclusion") == "skipped":
        return True
    if row.get("conclusion") not in ("failure", "cancelled"):
        return False
    endpoint = f"repos/{REPO}/actions/runs/{row['id']}/attempts/1/jobs"
    data = json.loads(query(["gh", "api", endpoint]))
    jobs = data.get("jobs")
    if data.get("total_count") != 1 or not isinstance(jobs, list) or len(jobs) != 1:
        return False
    job = jobs[0]
    if (job.get("name") != "sync" or job.get("run_id") != row["id"]
            or job.get("run_attempt") != 1 or job.get("status") != "completed"):
        return False
    calls = [step for step in job.get("steps") or []
             if step.get("name") == "Call sales Plaud sync endpoint"]
    return (len(calls) == 1 and calls[0].get("status") == "completed"
            and calls[0].get("conclusion") == "skipped")


def dispatch(role, now, root, send=gh):
    slot = local_slot(role, now)
    if not slot or (root / slot).exists():
        return False
    if send(["gh","variable","get","SALES_PLAUD_DRIVER","--repo",REPO]) != "mac":
        return False
    if role == "backup":
        prior = runs(json.loads(send(["gh","api",HISTORY])))
        if any(matches(row,slot) and not unsent(row, send) for row in prior.values()):
            return False
    # Claim before sending. Even a client timeout may have reached GitHub.
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        (root / slot).mkdir(mode=0o700)
    except FileExistsError:
        return False
    send(["gh","workflow","run",WORKFLOW,"--repo",REPO,"--ref","main","-f","slot="+slot])
    return True


def first(payload, slot, run_id, number, now):
    if not slot or slot != scheduled_slot(now):
        raise ValueError("Outside current dispatch window")
    rows = runs(payload)
    current = rows.get(number)
    if (not current or current["id"] != run_id or not matches(current,slot)
            or scheduled_slot(created(current)) != slot):
        raise ValueError("Current run is missing or mistimed")
    start = dt.datetime.strptime(slot, FORMAT).replace(tzinfo=JST)
    # Lower run numbers may be absent temporarily. Never infer ownership
    # from a gap. A run before the slot is the lower bound for this scan.
    for n in range(number-1, 0, -1):
        previous = rows.get(n)
        if not previous:
            raise ValueError("Gap in workflow history")
        if created(previous) < start:
            break
        if matches(previous,slot) and not unsent(previous, gh):
            return False
    return True


def guard():
    slot = os.environ.get("PLAUD_SLOT", "")
    if os.environ["GITHUB_EVENT_NAME"] == "workflow_dispatch" and not slot:
        return True  # explicit manual run
    if os.environ.get("PLAUD_DRIVER") != "mac":
        return not slot
    number = int(os.environ["GITHUB_RUN_NUMBER"])
    run_id = int(os.environ["GITHUB_RUN_ID"])
    payload = json.loads(gh(["gh","api",HISTORY]))
    if os.environ["GITHUB_EVENT_NAME"] == "schedule":
        current = runs(payload).get(number)
        if not current or current["id"] != run_id:
            raise ValueError("Missing scheduled run")
        slot = scheduled_slot(created(current))
        if not slot:
            return True  # preserve off-slot schedule
    return first(payload, slot, run_id, number, dt.datetime.now(JST))


if __name__ == "__main__":
    try:
        if sys.argv[1] == "plist":
            sys.stdout.buffer.write(plist(sys.argv[2]))
        elif sys.argv[1] == "guard":
            print("call=" + str(guard()).lower())
        else:
            dispatch(sys.argv[1], dt.datetime.now(JST),
                     Path.home()/"Library"/"Application Support"/"plaud-pair")
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        sys.exit("Plaud dispatch could not be verified; check workflow history before retrying.")
