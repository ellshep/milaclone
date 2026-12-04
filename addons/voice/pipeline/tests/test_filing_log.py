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
        self.lists = []
        self.items = {"home": []}
        self.calls = []
        self.fail_create = False
        self.documents_created = 0
        self.log_id = None
        self.legacy_id = None
        self.target = None
        self.revision = None
        self.replies = {}
        self.reject_move = False
        self.log_in_trash = False

    def add_board(self, canvas_id, created_at, *, access=False):
        board = {"id": f"i_{canvas_id}", "type": "board", "_childTitle": "Logs", "_childAgentAccess": access,
                 "createdAt": created_at, "data": {"childCanvasId": canvas_id}}
        self.items["home"].append(board)
        self.items[canvas_id] = []
        return board

    def move_log(self, card_id, position):
        card = next(it for items in self.items.values() for it in items if it["id"] == card_id)
        self.items[card["canvasId"]].remove(card)
        card.update(position, parentItemId=None)
        self.items[card["canvasId"]].append(card)
        self.target = card["canvasId"]
        self.log_id = card_id
        return card

    def __call__(self, req):
        path = req.url.path
        body = json.loads(req.content) if req.content else None
        self.calls.append((req.method, path, body))
        if (req.method, path) in self.replies:
            return httpx.Response(200, json=self.replies[(req.method, path)])
        match req.method, path.split("/")[2:]:
            case "GET", ["tasks"]:
                return httpx.Response(200, json={"tasks": self.tasks})
            case "GET", ["root"]:
                assert req.url.params["filingLog"] == "true"
                log_id = self.log_id or self.legacy_id
                location = next((cid for cid, items in self.items.items()
                                 if any(it["id"] == log_id for it in items)), None)
                log = {"id": log_id, "canvasId": location} if location is not None else None
                return httpx.Response(200, json={"rootCanvasId": "home", "filingLog": log,
                                                 "filingLogInTrash": self.log_in_trash,
                                                 "filingLogTarget": self.target})
            case "GET", ["tasks", "priorities"]:
                return httpx.Response(200, json={"text": None})
            case "GET", ["tasks", "lists"]:
                return httpx.Response(200, json={"lists": self.lists})
            case "PUT", ["tasks", "rank"]:
                return httpx.Response(200, json={"ranked": len(body["ranks"]), "moved": 0, "movesSkipped": []})
            case "GET", ["canvas", canvas_id]:
                items = self.items[canvas_id]
                if req.url.params.get("filingLog") == "true":
                    self.revision = "canvas-snapshot"
                    items = [{**it, "filingLogRevision": self.revision} if it["id"] == self.log_id else it
                             for it in items]
                return httpx.Response(200, json={"items": items})
            case "POST", ["item"] if body["type"] == "board":
                assert body["canvasId"] == "home" and body["data"] == {"title": "Logs"}
                assert body["filingLog"] is True
                if self.fail_create:
                    return httpx.Response(500, json={"error": "board create failed"})
                board = self.add_board("logs", 10, access=True)
                if "filingLogItemId" in body:
                    self.move_log(body["filingLogItemId"], {"canvasId": "logs", "x": 60, "y": 60})
                else:
                    self.target = "logs"
                return httpx.Response(200, json=board)
            case "POST", ["item"]:
                assert body["filingLog"] is True
                assert "filingLog" not in body["data"]
                self.documents_created += 1
                card = {key: value for key, value in body.items() if key != "filingLog"}
                card.update(id=f"i_log{self.documents_created}", createdAt=100 + self.documents_created)
                card["data"]["filingLog"] = True
                self.items[body["canvasId"]].append(card)
                self.log_id = card["id"]
                self.target = body["canvasId"]
                return httpx.Response(200, json=card)
            case "POST", ["item", card_id, "move"]:
                assert body["filingLog"] is True
                if self.reject_move:
                    return httpx.Response(409, json={"error": "filing log cannot be moved"})
                card = self.move_log(card_id, {key: value for key, value in body.items() if key != "filingLog"})
                self.revision = "move-snapshot"
                return httpx.Response(200, json={**card, "filingLogRevision": self.revision})
            case "PATCH", ["item", card_id]:
                assert body["filingLog"] is True
                assert "filingLog" not in body["data"]
                card = next(it for items in self.items.values() for it in items if it["id"] == card_id)
                assert set(body) == {"filingLog", "filingLogRevision", "data"}
                assert self.revision and body["filingLogRevision"] == self.revision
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
    assert log["data"]["title"] == "Renamed by the owner"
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
    assert methods_and_paths.count(("GET", "/api/canvas/home")) == 1
    assert methods_and_paths.count(("GET", "/api/canvas/logs")) == 2
    assert ("PATCH", "/api/canvas/logs") not in methods_and_paths
    assert methods_and_paths.count(("POST", "/api/item")) == 3


def test_ranker_moves_marked_log_to_oldest_logs_board_with_history(board_api, monkeypatch):
    newer = board_api.add_board("newer", 2)
    older = board_api.add_board("older", 1, access=True)  # Home's response is in stacking order, not creation order.
    board_api.target = "older"
    history = {"type": "doc", "content": [
        {"type": "heading", "attrs": {"level": 2}, "content": [{"type": "text", "text": "2026-11-21 03:00 UTC"}]},
        {"type": "paragraph", "content": [{"type": "text", "text": "Last night's filing"}]},
    ]}
    legacy = {"id": "i_legacy", "type": "document", "canvasId": "home", "parentItemId": "i_column", "createdAt": 3,
              "data": {"title": "Renamed log", "filingLog": True, "doc": history,
                       "text": "2026-11-21 03:00 UTC\nLast night's filing"}}
    personal = {"id": "i_personal", "type": "document", "x": 400, "w": 300,
                "data": {"title": "Filing log", "text": "Personal notes"}}
    copy = {**deepcopy(legacy), "id": "i_copy", "canvasId": "older", "createdAt": 0}
    original_copy = deepcopy(copy)
    malformed_unmarked = {"id": "i_other", "type": "document", "data": ["Personal notes"]}
    board_api.items["home"].append(legacy)
    board_api.legacy_id = legacy["id"]
    board_api.items["older"].extend([personal, copy, malformed_unmarked])

    assert board_api.run() == 0
    assert board_api.items["home"] == [newer, older] and board_api.items["newer"] == []
    assert older["_childAgentAccess"] and not newer["_childAgentAccess"]
    assert board_api.items["older"] == [personal, copy, malformed_unmarked, legacy]
    assert personal["data"]["text"] == "Personal notes"
    assert legacy["data"]["title"] == "Renamed log"
    assert legacy["data"]["doc"] == {"type": "doc", "content": [
        {"type": "heading", "attrs": {"level": 2}, "content": [{"type": "text", "text": "2026-11-22 03:00 UTC"}]},
        {"type": "paragraph", "content": [{"type": "text", "text": "No Inbox tasks to file."}]},
        *history["content"],
    ]}
    assert legacy["data"]["text"] == (
        "2026-11-22 03:00 UTC\nNo Inbox tasks to file.\n\n2026-11-21 03:00 UTC\nLast night's filing"
    )
    assert ("POST", "/api/item/i_legacy/move", {"canvasId": "older", "filingLog": True, "x": 740, "y": 60}) in board_api.calls

    home_copy = {**deepcopy(original_copy), "id": "i_home_copy", "canvasId": "home"}
    backup = deepcopy(home_copy)
    board_api.items["home"].append(home_copy)
    monkeypatch.setattr(rank, "stamp", lambda _: "2026-11-23 03:00 UTC")
    assert board_api.run() == 0
    assert copy == original_copy
    assert board_api.items["home"] == [newer, older, backup]
    assert legacy["data"]["text"] == (
        "2026-11-23 03:00 UTC\nNo Inbox tasks to file.\n\n2026-11-22 03:00 UTC\nNo Inbox tasks to file.\n\n"
        "2026-11-21 03:00 UTC\nLast night's filing"
    )
    assert not any(method == "POST" and path == "/api/item" for method, path, _ in board_api.calls)
    assert not any(method == "GET" and path == "/api/canvas/newer" for method, path, _ in board_api.calls)
    assert not any(method == "GET" and path == "/api/canvas/home" for method, path, _ in board_api.calls)


def test_blocked_logs_is_left_alone_and_new_destination_is_reused(board_api):
    private = board_api.add_board("private", 1)
    personal = {"id": "i_personal", "type": "document", "data": {"text": "Personal notes"}}
    board_api.items["private"].append(personal)
    assert board_api.run() == 0
    assert board_api.items["home"][0] == private and not private["_childAgentAccess"]
    assert board_api.items["private"] == [personal]
    board = board_api.items["home"][1]
    assert board["_childTitle"] == "Logs" and board["_childAgentAccess"]
    log, = board_api.items["logs"]
    assert log["data"]["filingLog"] is True

    board["_childAgentAccess"] = False
    private["_childAgentAccess"] = True
    assert board_api.run() == 0
    assert log["data"]["text"].count("No Inbox tasks to file.") == 2
    board_api.items["logs"].clear()
    assert board_api.run() == 0
    replacement, = board_api.items["logs"]
    assert replacement["id"] != log["id"]
    assert board_api.items["home"] == [private, board]
    assert not board["_childAgentAccess"] and private["_childAgentAccess"]
    assert board_api.items["private"] == [personal]
    assert not any(path == "/api/canvas/private" for _, path, _ in board_api.calls)


@pytest.mark.parametrize("old_title, destination", [("Logs", "older"), ("Archive", "older"), ("Archive", "logs")])
def test_original_log_follows_the_oldest_logs_board_after_rename(board_api, monkeypatch, old_title, destination):
    older = board_api.add_board("older", 1, access=True)
    older["_childTitle"] = "Personal"
    newer = board_api.add_board("newer", 2, access=True)
    unrelated = board_api.add_board("unrelated", 3)
    unrelated["_childTitle"] = "Archive"
    board_api.target = "newer"
    assert board_api.run() == 0
    log, = board_api.items["newer"]
    old_id = log["id"]

    if destination != "logs":
        older["_childTitle"] = "Logs"
    newer["_childTitle"] = old_title
    board_api.target = destination if destination != "logs" else None
    monkeypatch.setattr(rank, "stamp", lambda _: "2026-11-23 03:00 UTC")
    assert board_api.run() == 0
    assert board_api.items["newer"] == []
    moved, = board_api.items[destination]
    assert moved["id"] == old_id
    assert moved["data"]["text"] == (
        "2026-11-23 03:00 UTC\nNo Inbox tasks to file.\n\n2026-11-22 03:00 UTC\nNo Inbox tasks to file."
    )
    assert not any(path == "/api/canvas/unrelated" for _, path, _ in board_api.calls)


@pytest.mark.parametrize("nested", [True, False])
def test_blocked_canonical_source_survives_rename_or_nesting(board_api, monkeypatch, nested):
    original = board_api.add_board("original", 1, access=True)
    board_api.add_board("other", 2, access=True)
    board_api.target = "original"
    assert board_api.run() == 0
    log, = board_api.items["original"]
    original["_childAgentAccess"] = False
    if nested:
        board_api.items["home"].remove(original)
        board_api.items["other"].append(original)
    else:
        original["_childTitle"] = "Archive"

    board_api.calls.clear()
    monkeypatch.setattr(rank, "stamp", lambda _: "2026-11-23 03:00 UTC")
    assert board_api.run() == 0
    assert board_api.items["original"] == [log]
    assert "2026-11-23 03:00 UTC" in log["data"]["text"]
    assert not original["_childAgentAccess"]
    assert [(method, path) for method, path, _ in board_api.calls if "/canvas/" in path] == [
        ("GET", "/api/canvas/original"),
    ]
    assert not any(method == "POST" for method, _, _ in board_api.calls)

    original["_childAgentAccess"] = True
    board_api.target = "other"
    assert board_api.run() == 0
    assert not board_api.items["original"]
    assert board_api.items["other"][-1] == log


def test_supported_formatting_preserves_the_existing_run(board_api):
    board_api.add_board("logs", 1, access=True)
    heading = {"type": "heading", "attrs": {"level": 2},
               "content": [{"type": "text", "text": "2026-11-21 03:00 UTC"}]}
    log = {"id": "i_formatted", "canvasId": "logs", "type": "document", "createdAt": 2, "data": {
        "filingLog": True,
        "doc": {"type": "doc", "content": [
            heading,
            {"type": "paragraph", "content": [
                {"type": "text", "marks": [{"type": "bold"}], "text": "Previous"},
                {"type": "hardBreak"}, {"type": "text", "text": "filing from 2026-11-21 03:00 UTC"},
            ]},
        ]},
    }}
    board_api.items["logs"].append(log)
    board_api.target = "logs"
    board_api.log_id = log["id"]
    assert board_api.run() == 0
    assert log["data"]["doc"]["content"][-2:] == [
        heading,
        {"type": "paragraph", "content": [
            {"type": "text", "text": "Previous"}, {"type": "hardBreak"},
            {"type": "text", "text": "filing from 2026-11-21 03:00 UTC"},
        ]},
    ]
    assert log["data"]["text"].endswith("Previous\nfiling from 2026-11-21 03:00 UTC")


def test_multiline_task_with_timestamp_line_survives_next_append(board_api, monkeypatch):
    board_api.lists = [{"id": "i_list", "title": "Garden"}]
    monkeypatch.setenv("FAKE_LLM_RESPONSE", json.dumps({
        "tasks": [{"n": 1, "score": 50, "reason": "Mail", "move": "none"}],
        "filing": [{"n": 1, "list": None, "reason": "Mail"}],
    }))
    title = "Read notes\n2026-11-21 03:00 UTC\nFile them"
    board_api.tasks[0].update(text=title, inbox=True)
    assert board_api.run() == 0
    log, = board_api.items["logs"]
    first_run = deepcopy(log["data"]["doc"]["content"])
    assert len(first_run) == 2 and first_run[1]["type"] == "paragraph"
    assert log["data"]["text"] == f'2026-11-22 03:00 UTC\nLeft "{title}" in the Inbox: Mail'

    monkeypatch.setattr(rank, "stamp", lambda _: "2026-11-23 03:00 UTC")
    board_api.tasks[0]["inbox"] = False
    assert board_api.run() == 0
    assert log["data"]["doc"]["content"][2:] == first_run
    assert log["data"]["text"] == (
        f'2026-11-23 03:00 UTC\nNo Inbox tasks to file.\n\n'
        f'2026-11-22 03:00 UTC\nLeft "{title}" in the Inbox: Mail'
    )


def test_untracked_marked_copy_in_logs_is_left_alone(board_api):
    board_api.add_board("logs", 1, access=True)
    board_api.target = "logs"
    backup = {"id": "i_backup", "type": "document", "data": {"filingLog": True, "text": "Backup"}}
    board_api.items["logs"].append(backup)
    assert board_api.run() == 0
    old, new = board_api.items["logs"]
    assert old["id"] == "i_backup" and old["data"]["text"] == "Backup"
    assert new["data"]["text"] == "2026-11-22 03:00 UTC\nNo Inbox tasks to file."


@pytest.mark.parametrize("source, eligible", [("home", True), ("archive", False), ("archive", True)])
def test_moved_canonical_log_uses_the_current_target(board_api, capsys, monkeypatch, source, eligible):
    board_api.add_board("archive", 1, access=True)["_childTitle"] = "Archive"
    assert board_api.run() == 0
    log, = board_api.items["logs"]
    old_data = deepcopy(log["data"])
    board_api.items["logs"].remove(log)
    log["canvasId"] = source
    board_api.items[source].append(log)
    if source == "archive" and eligible:
        board_api.items["home"][0]["_childTitle"] = "Logs"
        board_api.items["home"][1]["_childTitle"] = "Archive"
        board_api.target = "archive"
    board_api.reject_move = not eligible
    capsys.readouterr()
    board_api.calls.clear()
    monkeypatch.setattr(rank, "stamp", lambda _: "2026-11-23 03:00 UTC")

    assert board_api.run() == 0
    output = capsys.readouterr().out
    if eligible:
        target = "logs" if source == "home" else "archive"
        assert board_api.items[target] == [log]
        assert log["data"]["text"] == f"2026-11-23 03:00 UTC\nNo Inbox tasks to file.\n\n{old_data['text']}"
        assert 'rank.log_failed' not in output
    else:
        assert board_api.items["archive"] == [log] and board_api.items["logs"] == []
        assert log["data"] == old_data
        assert 'rank.log_failed' in output and 'rank.done' in output
        assert all("/api/canvas/archive" != path for _, path, _ in board_api.calls)
        assert any(method == "POST" and path == f"/api/item/{log['id']}/move"
                   for method, path, _ in board_api.calls)


def test_rejected_move_then_trash_pauses_logging_until_the_original_is_restored(board_api, capsys):
    original = board_api.add_board("original", 1, access=True)
    board_api.add_board("other", 2, access=True)
    board_api.target = "original"
    assert board_api.run() == 0
    log, = board_api.items["original"]
    original["_childTitle"] = "Archive"
    board_api.target = "other"
    board_api.reject_move = True

    assert board_api.run() == 0
    assert 'rank.log_failed' in capsys.readouterr().out
    assert board_api.items["original"] == [log]
    assert board_api.items["other"] == []

    original["_childAgentAccess"] = False
    board_api.target = "original"
    board_api.items["original"].clear()
    board_api.log_in_trash = True
    board_api.calls.clear()
    assert board_api.run() == 0
    output = capsys.readouterr().out
    assert 'rank.log_failed' in output and 'Filing log is in Trash' in output and 'rank.done' in output
    assert not any(path.startswith("/api/item") for _, path, _ in board_api.calls)
    assert board_api.items["original"] == board_api.items["other"] == []

    board_api.log_in_trash = False
    board_api.items["original"].append(log)
    prior_history = log["data"]["text"]
    assert board_api.run() == 0
    assert board_api.items["original"] == [log]
    assert log["data"]["text"].endswith(f"\n\n{prior_history}")
    board_api.items["original"].clear()
    assert board_api.run() == 0
    replacement, = board_api.items["original"]
    assert replacement["id"] != log["id"]
    assert board_api.items["other"] == [] and not original["_childAgentAccess"]


@pytest.mark.parametrize("has_tasks", [True, False])
@pytest.mark.parametrize("doc", [
    None,
    {"type": "doc", "content": {}},
    {"type": "doc", "content": []},
    {"type": "doc", "content": [{"type": []}]},
    {"type": "doc", "content": [{"type": "unknownBlock"}]},
    {"type": "doc", "content": [{"type": "paragraph"}]},
    {"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "Last run"}]}]},
    {"type": "doc", "content": [
        {"type": "paragraph", "content": [{"type": "text", "text": "2026-11-21 03:00 UTC"}]},
        {"type": "paragraph", "content": [{"type": "text", "text": "Last night's decision"}]},
        {"type": "heading", "content": [{"type": "text", "text": "2026-11-20 03:00 UTC"}]},
    ]},
    {"type": "doc", "content": [
        {"type": "heading", "content": [{"type": "text", "text": "2026-11-21 03:00 UTC"}]},
        {"type": "paragraph", "content": [{"type": "text", "text": "2026-11-20 03:00 UTC"}]},
        {"type": "paragraph", "content": [{"type": "text", "text": "A decision from the middle run"}]},
        {"type": "heading", "content": [{"type": "text", "text": "2026-11-19 03:00 UTC"}]},
    ]},
    {"type": "doc", "content": [
        {"type": "heading", "content": [{"type": "text", "text": "2026-11-21 03:00 UTC"}]},
        {"type": "blockquote", "content": [
            {"type": "heading", "content": [{"type": "text", "text": "2026-11-20 03:00 UTC"}]},
            {"type": "paragraph", "content": [{"type": "text", "text": "A quoted decision"}]},
        ]},
        {"type": "heading", "content": [{"type": "text", "text": "2026-11-19 03:00 UTC"}]},
    ]},
    {"type": "doc", "content": [
        {"type": "heading", "content": [{"type": "text", "text": "2026-11-21 03:00 UTC"}]},
        {"type": "paragraph", "content": [
            {"type": "text", "text": 'Left "Buy stamps" in the Inbox: Mail'},
            {"type": "hardBreak"}, {"type": "text", "text": "2026-11-20 03:00 UTC"},
            {"type": "hardBreak"}, {"type": "text", "text": 'Left "Read report" in the Inbox: Review'},
        ]},
    ]},
    {"type": "doc", "content": [
        {"type": "heading", "content": [{"type": "text", "text": "2026-11-21 03:00 UTC"}]},
        {"type": "paragraph", "content": [
            {"type": "text", "text": 'Left "Buy stamps" in the Inbox: Mail'},
            {"type": "hardBreak"}, {"type": "text", "text": "2026-11-20 03:00 UTC"},
        ]},
        {"type": "paragraph", "content": [{"type": "text", "text": 'Moved "Receipts" to Admin: Expenses'}]},
    ]},
    {"type": "doc", "content": [
        {"type": "heading", "content": [{"type": "text", "text": "2026-11-21 03:00 UTC"}]},
        {"type": "heading", "content": [{"type": "text", "text": 'Left "Buy stamps" in the Inbox: Mail'}]},
    ]},
    {"type": "doc", "content": [{"type": "paragraph", "content": {}}]},
    {"type": "doc", "content": [{"type": "heading", "content": [{"type": "text", "text": None}]}]},
    {"type": "doc", "content": [{"type": "heading", "content": [{"type": "unknownInline"}]}]},
    {"type": "doc", "content": [{"type": "heading", "content": [{"type": "hardBreak", "text": "Lost run"}]}]},
    {"type": "doc", "content": [{"type": "blockquote", "content": [{"type": "unknownBlock"}]}]},
])
def test_malformed_history_is_reported_without_overwriting_it(board_api, capsys, has_tasks, doc):
    board_api.add_board("logs", 1, access=True)
    log = {"id": "i_bad", "canvasId": "logs", "type": "document", "createdAt": 2,
           "data": {"filingLog": True, "doc": doc, "text": "Stored history"}}
    board_api.items["logs"].append(log)
    board_api.target = "logs"
    board_api.log_id = log["id"]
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


def test_visible_history_requires_a_run_heading():
    former_heading = {"type": "paragraph", "content": [{"type": "text", "text": "2026-11-21 03:00 UTC"}]}
    decision = {"type": "paragraph", "content": [{"type": "text", "text": "Last night's filing"}]}
    with pytest.raises(ValueError, match="without run headings"):
        rank.log_runs({"type": "doc", "content": [former_heading, decision]})


@pytest.mark.parametrize("method,path,reply", [
    ("GET", "/api/root", {"rootCanvasId": "home"}),
    ("GET", "/api/root", {"rootCanvasId": "home", "filingLog": [],
                         "filingLogTarget": "logs", "filingLogInTrash": False}),
    ("GET", "/api/canvas/logs", {"items": {}}),
    ("GET", "/api/canvas/logs", {"items": [{"id": "i_note", "type": "note", "x": "bad"}]}),
    ("POST", "/api/item/i_legacy/move", {"id": "i_other", "type": "document"}),
    ("POST", "/api/item", {"data": []}),
])
def test_incompatible_board_replies_are_nonfatal(board_api, capsys, method, path, reply):
    if path != "/api/item":
        board_api.add_board("logs", 1, access=True)
        board_api.target = "logs"
    if path.endswith("/move"):
        board_api.legacy_id = "i_legacy"
        board_api.items["home"].append({"id": "i_legacy", "type": "document", "createdAt": 2,
                                       "data": {"filingLog": True}})
    board_api.replies[(method, path)] = reply
    assert board_api.run() == 0
    events = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert any(e["event"] == "rank.done" for e in events)
    failure = next(e for e in events if e["event"] == "rank.log_failed")
    assert "incompatible filing log response" in failure["error"]
    assert not any(method == "PATCH" for method, _, _ in board_api.calls)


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
