"""Exercise the ranker and its board API calls together without a live board."""

import json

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
                return httpx.Response(200, json={"ranked": len(body["ranks"])})
            case "GET", ["canvas", canvas_id]:
                return httpx.Response(200, json={"items": self.items[canvas_id]})
            case "PATCH", ["canvas", canvas_id]:
                assert body == {"agentAccess": True}
                board = next(it for it in self.items["home"] if it["data"].get("childCanvasId") == canvas_id)
                board["_childAgentAccess"] = True
                return httpx.Response(200, json={"agentAccess": True})
            case "POST", ["item"] if body["type"] == "board":
                assert body["canvasId"] == "home" and body["data"] == {"title": "Logs"}
                if self.fail_create:
                    return httpx.Response(500, json={"error": "board create failed"})
                return httpx.Response(200, json=self.add_board("logs", 10))
            case "POST", ["item"]:
                card = {**body, "id": "i_new"}
                self.items[body["canvasId"]].append(card)
                return httpx.Response(200, json=card)
            case "POST", ["item", card_id, "move"]:
                card = next(it for it in self.items["home"] if it["id"] == card_id)
                self.items["home"].remove(card)
                card.update(body, parentItemId=None)
                self.items[body["canvasId"]].append(card)
                return httpx.Response(200, json=card)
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
    monkeypatch.setattr(rank, "stamp", lambda _: "2026-11-23 03:00 UTC")
    assert board_api.run() == 0
    assert board_api.items["home"] == [board] and board_api.items["logs"] == [log]
    assert log["data"]["doc"] == {"type": "doc", "content": [
        {"type": "heading", "attrs": {"level": 2}, "content": [{"type": "text", "text": "2026-11-23 03:00 UTC"}]},
        {"type": "paragraph", "content": [{"type": "text", "text": "No Inbox tasks to file."}]},
        *first_nodes,
    ]}
    assert log["data"]["text"] == f"2026-11-23 03:00 UTC\nNo Inbox tasks to file.\n\n{first_text}"
    assert [(m, p) for m, p, _ in board_api.calls if m != "GET"] == [
        ("PUT", "/api/tasks/rank"), ("POST", "/api/item"), ("PATCH", "/api/canvas/logs"), ("POST", "/api/item"),
        ("PUT", "/api/tasks/rank"), ("PATCH", "/api/item/i_new"),
    ]


def test_ranker_moves_marked_log_to_oldest_logs_board_with_history(board_api):
    newer = board_api.add_board("newer", 2)
    older = board_api.add_board("older", 1)  # Home's response is in stacking order, not creation order.
    history = {"type": "doc", "content": [
        {"type": "heading", "attrs": {"level": 2}, "content": [{"type": "text", "text": "2026-11-21 03:00 UTC"}]},
        {"type": "paragraph", "content": [{"type": "text", "text": "Last night's filing"}]},
    ]}
    legacy = {"id": "i_legacy", "type": "document", "canvasId": "home", "parentItemId": "i_column",
              "data": {"title": "Renamed log", "filingLog": True, "doc": history,
                       "text": "2026-11-21 03:00 UTC\nLast night's filing"}}
    personal = {"id": "i_personal", "type": "document", "x": 400, "w": 300,
                "data": {"title": "Filing log", "text": "Personal notes"}}
    board_api.items["home"].append(legacy)
    board_api.items["older"].append(personal)

    assert board_api.run() == 0
    assert board_api.items["home"] == [newer, older] and board_api.items["newer"] == []
    assert older["_childAgentAccess"] and not newer["_childAgentAccess"]
    assert board_api.items["older"] == [personal, legacy] and personal["data"]["text"] == "Personal notes"
    assert legacy["data"]["doc"] == {"type": "doc", "content": [
        {"type": "heading", "attrs": {"level": 2}, "content": [{"type": "text", "text": "2026-11-22 03:00 UTC"}]},
        {"type": "paragraph", "content": [{"type": "text", "text": "No Inbox tasks to file."}]},
        *history["content"],
    ]}
    assert legacy["data"]["text"] == (
        "2026-11-22 03:00 UTC\nNo Inbox tasks to file.\n\n2026-11-21 03:00 UTC\nLast night's filing"
    )
    assert ("POST", "/api/item/i_legacy/move", {"canvasId": "older", "x": 740, "y": 60}) in board_api.calls
    assert not any(method == "POST" and path == "/api/item" for method, path, _ in board_api.calls)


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
