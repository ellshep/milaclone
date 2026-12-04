"""Exercise the ranker and its board API calls together without a live board."""

import json
from copy import deepcopy

import httpx
import pytest

from ingest import rank
from ingest.config import StepConfig
from ingest.tasks_client import TasksClient

FAKE = StepConfig("rank", "fake", "fake")


class BoardAPI:
    def __init__(self):
        self.tasks = [{"id": "t1", "tier": "rest", "text": "Buy stamps"}]
        self.items = {"home": []}
        self.calls = []
        self.fail_create = False
        self.documents_created = 0

    def add_board(self, canvas_id, created_at):
        board = {"id": f"i_{canvas_id}", "type": "board", "_childTitle": "Logs", "_childAgentAccess": False,
                 "createdAt": created_at, "data": {"childCanvasId": canvas_id}}
        self.items["home"].append(board)
        self.items[canvas_id] = []
        return board

    def __call__(self, req):
        path = req.url.path
        body = json.loads(req.content) if req.content else None
        self.calls.append((req.method, path, body))
        match req.method, path.split("/")[2:]:
            case "GET", ["tasks"]:
                return httpx.Response(200, json={"tasks": self.tasks})
            case "GET", ["root"]:
                return httpx.Response(200, json={"rootCanvasId": "home"})
            case "GET", ["tasks", "priorities"]:
                return httpx.Response(200, json={"text": None})
            case "PUT", ["tasks", "rank"]:
                return httpx.Response(200, json={"ranked": len(body["ranks"]), "moved": 0, "movesSkipped": []})
            case "GET", ["canvas", canvas_id]:
                return httpx.Response(200, json={"items": self.items[canvas_id]})
            case "POST", ["item"] if body["type"] == "board":
                assert body["canvasId"] == "home" and body["data"] == {"title": "Logs"}
                if self.fail_create:
                    return httpx.Response(500, json={"error": "board create failed"})
                return httpx.Response(200, json=self.add_board("logs", 10))
            case "POST", ["item"]:
                self.documents_created += 1
                card = {**body, "id": f"i_log{self.documents_created}", "createdAt": 100 + self.documents_created}
                self.items[body["canvasId"]].append(card)
                return httpx.Response(200, json=card)
            case "POST", ["item", card_id, "move"]:
                card = next(it for items in self.items.values() for it in items if it["id"] == card_id)
                self.items[card["canvasId"]].remove(card)
                card.update(body, parentItemId=None)
                self.items[body["canvasId"]].append(card)
                return httpx.Response(200, json=card)
            case "PATCH", ["item", board_id] if "initializeAgentAccessFor" in body:
                board = next(it for it in self.items["home"] if it["id"] == board_id)
                canvas_id = board["data"]["childCanvasId"]
                assert body == {"initializeAgentAccessFor": canvas_id}
                if board["data"].get("agentAccessInitializedFor") != canvas_id:
                    board["data"]["agentAccessInitializedFor"] = canvas_id
                    board["_childAgentAccess"] = True
                return httpx.Response(200, json=board)
            case "PATCH", ["item", card_id]:
                card = next(it for items in self.items.values() for it in items if it["id"] == card_id)
                card["data"].update(body["data"])
                return httpx.Response(200, json=card)
        raise AssertionError(f"Unexpected request: {req.method} {path}")

    def run(self):
        with httpx.Client(transport=httpx.MockTransport(self)) as http:
            return rank.run(FAKE, TasksClient("http://app:4321", "test-token", http=http), "off")


@pytest.fixture
def board_api(monkeypatch):
    monkeypatch.setenv("FAKE_LLM_RESPONSE", '{"tasks":[{"n":1,"score":50,"reason":"Mail","move":"none"}]}')
    monkeypatch.setattr(rank, "stamp", lambda _: "2026-11-22 03:00 UTC")
    return BoardAPI()


def test_ranker_creates_logs_on_home_and_reuses_it(board_api, monkeypatch):
    assert board_api.run() == 0
    board, = board_api.items["home"]
    log, = board_api.items["logs"]
    assert board["_childTitle"] == "Logs" and board["_childAgentAccess"]
    assert log["type"] == "document" and log["data"]["filingLog"] is True
    assert log["data"]["title"] == "Filing log"
    first_nodes = [
        {"type": "heading", "attrs": {"level": 2}, "content": [{"type": "text", "text": "2026-11-22 03:00 UTC"}]},
        {"type": "paragraph", "content": [{"type": "text", "text": "No Inbox tasks to file."}]},
    ]
    first_text = "2026-11-22 03:00 UTC\nNo Inbox tasks to file."
    assert log["data"]["doc"] == {"type": "doc", "content": first_nodes}
    assert log["data"]["text"] == first_text

    log["data"]["title"] = "Renamed by the owner"
    board["_childAgentAccess"] = False
    monkeypatch.setattr(rank, "stamp", lambda _: "2026-11-23 03:00 UTC")
    assert board_api.run() == 0
    assert board_api.items["home"] == [board] and board_api.items["logs"] == [log]
    assert log["data"]["doc"] == {"type": "doc", "content": [
        {"type": "heading", "attrs": {"level": 2}, "content": [{"type": "text", "text": "2026-11-23 03:00 UTC"}]},
        {"type": "paragraph", "content": [{"type": "text", "text": "No Inbox tasks to file."}]},
        *first_nodes,
    ]}
    assert log["data"]["text"] == f"2026-11-23 03:00 UTC\nNo Inbox tasks to file.\n\n{first_text}"
    assert not board["_childAgentAccess"]
    board_api.items["logs"].clear()
    assert board_api.run() == 0
    replacement, = board_api.items["logs"]
    assert replacement["id"] != log["id"] and replacement["data"]["filingLog"] is True
    assert not board["_childAgentAccess"]
    methods_and_paths = [(method, path) for method, path, _ in board_api.calls]
    assert methods_and_paths.count(("GET", "/api/canvas/home")) == 3
    assert methods_and_paths.count(("GET", "/api/canvas/logs")) == 3
    assert methods_and_paths.count(("PATCH", "/api/item/i_logs")) == 1
    assert methods_and_paths.count(("POST", "/api/item")) == 3


def test_ranker_moves_marked_log_to_oldest_logs_board_with_history(board_api, monkeypatch):
    newer = board_api.add_board("newer", 2)
    older = board_api.add_board("older", 1)  # Home's response is in stacking order, not creation order.
    history = {"type": "doc", "content": [
        {"type": "heading", "attrs": {"level": 2}, "content": [{"type": "text", "text": "2026-11-21 03:00 UTC"}]},
        {"type": "paragraph", "content": [{"type": "text", "text": "Last night's filing"}]},
    ]}
    legacy = {"id": "i_legacy", "type": "document", "canvasId": "home", "parentItemId": "i_column", "createdAt": 3,
              "data": {"title": "Renamed log", "filingLog": True, "doc": history,
                       "text": "2026-11-21 03:00 UTC\nLast night's filing"}}
    personal = {"id": "i_personal", "type": "document", "x": 400, "w": 300,
                "data": {"title": "Filing log", "text": "Personal notes"}}
    copy = {**deepcopy(legacy), "id": "i_copy", "canvasId": "older", "createdAt": 4}
    original_copy = deepcopy(copy)
    malformed_unmarked = {"id": "i_other", "type": "document", "data": ["Personal notes"]}
    board_api.items["home"].append(legacy)
    board_api.items["older"].extend([personal, copy, malformed_unmarked])

    assert board_api.run() == 0
    assert board_api.items["home"] == [newer, older] and board_api.items["newer"] == []
    assert older["_childAgentAccess"] and not newer["_childAgentAccess"]
    assert board_api.items["older"] == [personal, copy, malformed_unmarked, legacy]
    assert personal["data"]["text"] == "Personal notes"
    assert legacy["data"]["doc"] == {"type": "doc", "content": [
        {"type": "heading", "attrs": {"level": 2}, "content": [{"type": "text", "text": "2026-11-22 03:00 UTC"}]},
        {"type": "paragraph", "content": [{"type": "text", "text": "No Inbox tasks to file."}]},
        *history["content"],
    ]}
    assert legacy["data"]["text"] == (
        "2026-11-22 03:00 UTC\nNo Inbox tasks to file.\n\n2026-11-21 03:00 UTC\nLast night's filing"
    )
    assert ("POST", "/api/item/i_legacy/move", {"canvasId": "older", "x": 740, "y": 60}) in board_api.calls

    monkeypatch.setattr(rank, "stamp", lambda _: "2026-11-23 03:00 UTC")
    assert board_api.run() == 0
    assert copy == original_copy
    assert legacy["data"]["text"] == (
        "2026-11-23 03:00 UTC\nNo Inbox tasks to file.\n\n2026-11-22 03:00 UTC\nNo Inbox tasks to file.\n\n"
        "2026-11-21 03:00 UTC\nLast night's filing"
    )
    assert not any(method == "POST" and path == "/api/item" for method, path, _ in board_api.calls)


def test_original_log_follows_the_oldest_logs_board_after_rename(board_api, monkeypatch):
    older = board_api.add_board("older", 1)
    older["_childTitle"] = "Personal"
    board_api.add_board("newer", 2)
    assert board_api.run() == 0
    log, = board_api.items["newer"]
    old_id = log["id"]

    older["_childTitle"] = "Logs"
    monkeypatch.setattr(rank, "stamp", lambda _: "2026-11-23 03:00 UTC")
    assert board_api.run() == 0
    assert board_api.items["newer"] == []
    moved, = board_api.items["older"]
    assert moved["id"] == old_id
    assert moved["data"]["text"] == (
        "2026-11-23 03:00 UTC\nNo Inbox tasks to file.\n\n2026-11-22 03:00 UTC\nNo Inbox tasks to file."
    )


@pytest.mark.parametrize("has_tasks", [True, False])
@pytest.mark.parametrize("doc", [
    None,
    {"type": "doc", "content": {}},
    {"type": "doc", "content": [{"type": []}]},
    {"type": "doc", "content": [{"type": "paragraph", "content": {}}]},
    {"type": "doc", "content": [{"type": "heading", "content": [{"type": "text", "text": None}]}]},
])
def test_malformed_history_is_reported_without_overwriting_it(board_api, capsys, has_tasks, doc):
    board_api.add_board("logs", 1)
    log = {"id": "i_bad", "canvasId": "logs", "type": "document", "createdAt": 2,
           "data": {"filingLog": True, "doc": doc, "text": "Stored history"}}
    board_api.items["logs"].append(log)
    if not has_tasks:
        board_api.tasks = []

    assert board_api.run() == 0
    assert not any(method == "PATCH" and path == "/api/item/i_bad" for method, path, _ in board_api.calls)
    assert log["data"]["doc"] == doc and log["data"]["text"] == "Stored history"
    events = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert [e["event"] for e in events if e["event"].startswith("rank.")] == (
        ["rank.log_failed", "rank.done"] if has_tasks else ["rank.skip", "rank.log_failed"]
    )
    assert "invalid Filing log" in next(e["error"] for e in events if e["event"] == "rank.log_failed")


@pytest.mark.parametrize("has_tasks", [True, False])
def test_logs_board_create_failure_leaves_ranking_nonfatal(board_api, capsys, has_tasks):
    board_api.fail_create = True
    if not has_tasks:
        board_api.tasks = []
    assert board_api.run() == 0
    assert any(method == "PUT" and path == "/api/tasks/rank" for method, path, _ in board_api.calls) == has_tasks
    events = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert [e["event"] for e in events if e["event"].startswith("rank.")] == (
        ["rank.log_failed", "rank.done"] if has_tasks else ["rank.skip", "rank.log_failed"]
    )
    assert "board create failed" in next(e["error"] for e in events if e["event"] == "rank.log_failed")
