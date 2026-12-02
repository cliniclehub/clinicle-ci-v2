from __future__ import annotations

from collections import Counter
from collections.abc import Iterable
from typing import Any


def _webhook(input: dict[str, Any], output: dict[str, Any], seen: Counter[str]) -> None:
    if "failed" in output:
        status, message = output["failed"]
        seen[f"webhook failed:{status}:{message[:24]}"] += 1
    elif "receipt" in output:
        receipt = output["receipt"]
        seen["webhook ignored" if receipt.get("ignored") else "webhook duplicate"] += 1
        if receipt.get("ignored"):
            reason = next((call[5] for call in output["calls"] if call[0] == "attempt"), "")
            seen[f"webhook ignored:{reason.split(' ')[0]}"] += 1
        elif any(call[0] == "findRun" and call[2] is not None for call in output["calls"]):
            seen["webhook duplicate by the run receipt"] += 1
        else:
            seen["webhook duplicate by its deliveries"] += 1
    elif "admitted" in output:
        seen["webhook admitted"] += 1
        seen[f"webhook admitted:{'new id' if output['admitted'] == 'new' else 'its id'}"] += 1
    elif output.get("threw") == "call":
        seen["webhook a callback threw"] += 1
    if input["byPerson"]:
        seen["webhook by the person"] += 1
    if "payload" in input["event"]:
        seen["webhook payload filtered"] += 1
    if input["rate"] and len(input["rate"]) >= 10:
        seen["webhook rate list full"] += 1
    if input["inFlight"]:
        seen["webhook room post in flight"] += 1


def _app(input: dict[str, Any], output: dict[str, Any], seen: Counter[str]) -> None:
    for call in output["calls"]:
        if call[0] == "attempt":
            seen[f"app {call[3]}"] += 1
            if call[4] and call[4].startswith("Could not be handled"):
                seen["app poisoned"] += 1
        if call[0] == "merge" and call[4] is not None:
            seen[f"app merge {'joined' if call[4]['merged'] else 'full'}"] += 1
    for event in input["events"]:
        seen[f"app event:{event['kind']}"] += 1
        if "data" in event:
            seen["app data filtered"] += 1
    if output.get("threw"):
        seen["app rethrown"] += 1
    if output["cursor"] != input["cursor"]:
        seen["app cursor moved"] += 1


def _wait(input: dict[str, Any], output: dict[str, Any], seen: Counter[str]) -> None:
    before = {wait["key"]: wait for wait in input["waits"]}
    after = {wait["key"]: wait for wait in output["waits"]}
    for key, wait in before.items():
        ended = after.get(key, {}).get("ending")
        if key not in after:
            seen["wait posted and removed"] += 1
        elif ended and not wait.get("ending"):
            seen[f"wait ended:{ended['status']}"] += 1
        elif after[key]["nextCheckAt"] != wait["nextCheckAt"]:
            seen[f"wait rechecked:{wait['kind'].split('_')[0]}"] += 1
    for call in output["calls"]:
        if call[0] in ("followUp", "card"):
            seen[f"wait {call[0]}"] += 1
        if call[0] == "post":
            seen[f"wait post:{call[3]}"] += 1


def coverage(shows: Iterable[dict[str, Any]]) -> Counter[str]:
    seen: Counter[str] = Counter()
    for show in shows:
        kind = show["input"]["kind"]
        {"webhook": _webhook, "app": _app, "wait": _wait}[kind](show["input"], show["output"], seen)
    return seen
