"""milaclone's task API (docs/task-api.md): creates tasks for the ingest
pipeline, reads the focus order and writes the nightly ranking."""

from __future__ import annotations

from collections import Counter
from math import isfinite

import httpx

from .extract import ExtractedTask


class TaskAPIError(Exception):
    pass


TAGS_MAX = 100  # the most used ones, so the prompt and schema stay small


def _filing_id(value, field, *, nullable=False):
    if (nullable and value is None) or (isinstance(value, str) and value):
        return value
    raise TaskAPIError(f"incompatible filing log response: {field}")


class TasksClient:
    def __init__(self, app_url: str, token: str, http: httpx.Client | None = None):
        self.app_url = app_url.rstrip("/")
        self.token = token
        self.http = http or httpx.Client(timeout=15.0)

    def _call(self, method: str, path: str, **kw) -> dict:
        if not self.token:
            raise TaskAPIError("TASK_API_TOKEN is not set for the pipeline")
        try:
            r = self.http.request(method, self.app_url + path,
                                  headers={"Authorization": f"Bearer {self.token}"}, **kw)
        except httpx.HTTPError as e:
            raise TaskAPIError(f"task API unreachable: {e}") from e
        if r.status_code not in (200, 201):
            raise TaskAPIError(f"task API HTTP {r.status_code}: {r.text[:200]}")
        return r.json()

    def existing_tags(self) -> tuple[str, ...]:
        """Every tag on the task list (open and done), most used first."""
        counts, spelling = Counter(), {}
        for task in self._call("GET", "/api/tasks", params={"status": "all"}).get("tasks", []):
            for tag in task.get("tags") or []:
                if isinstance(tag, str) and tag.strip():
                    key = tag.strip().lower()
                    counts[key] += 1
                    spelling.setdefault(key, tag.strip())
        ranked = sorted(counts, key=lambda k: (-counts[k], k))[:TAGS_MAX]
        return tuple(spelling[k] for k in ranked)

    def filing_lists(self) -> dict[str, str]:
        """The lists labelled Filing, title -> id. A title two lists share is
        left out: naming it can't pick one, so those tasks go to the Inbox."""
        lists = self._call("GET", "/api/tasks/lists", params={"label": "Filing"}).get("lists", [])
        titles = [str(lst.get("title") or "").strip() for lst in lists]
        counts = Counter(t.lower() for t in titles)
        return {t: lst["id"] for t, lst in zip(titles, lists) if t and counts[t.lower()] == 1}

    def create(self, task: ExtractedTask, source: str, list_id: str | None = None) -> dict:
        """Returns {"task": {...}, "created": bool, "duplicate": bool}. The app
        skips a task whose title matches an open task (dedupe) and says so."""
        body = {
            "title": task.title,
            "notes": task.notes,
            "tags": task.tags,
            "dueDate": task.dueDate,
            "source": source,
            "dedupe": True,
        }
        if list_id:
            body["listId"] = list_id
        data = self._call("POST", "/api/tasks", json=body)
        return {"task": data["task"], "created": bool(data.get("created")),
                "duplicate": bool(data.get("duplicate"))}

    def focus(self, limit: str = "all") -> dict:
        """The focus order: {today, tasks, counts}, each task with its tier."""
        return self._call("GET", "/api/tasks", params={"view": "focus", "limit": limit})

    def priorities(self) -> str | None:
        """The Home note headed "Focus priorities", or None."""
        return self._call("GET", "/api/tasks/priorities").get("text")

    def _filing_object(self, method: str, path: str, **kw) -> dict:
        try:
            response = self._call(method, path, **kw)
        except ValueError as e:
            raise TaskAPIError(f"incompatible filing log response: {path}") from e
        if not isinstance(response, dict):
            raise TaskAPIError(f"incompatible filing log response: {path}")
        return response

    def _filing_items(self, canvas_id: str) -> list[dict]:
        items = self._filing_object("GET", f"/api/canvas/{canvas_id}").get("items")
        if not isinstance(items, list):
            raise TaskAPIError("incompatible filing log response: canvas items")
        for item in items:
            if not isinstance(item, dict):
                raise TaskAPIError("incompatible filing log response: canvas item")
            _filing_id(item.get("id"), "item ID")
            _filing_id(item.get("type"), "item type")
        return items

    def filing_log(self) -> tuple[dict | None, str, list[dict]]:
        """Return the original log, destination canvas ID, and items for placement."""
        def canonical(items, item_id):
            card = next((it for it in items if it["id"] == item_id and it["type"] == "document"), None)
            if card is None:
                raise TaskAPIError("canonical filing log is unavailable")
            return card

        root = self._filing_object("GET", "/api/root", params={"filingLog": "true"})
        if not {"filingLogTarget", "filingLog", "filingLogDestination"} <= root.keys():
            raise TaskAPIError("incompatible filing log response: missing state")
        home = _filing_id(root.get("rootCanvasId"), "Home canvas ID")
        logs = _filing_id(root["filingLogTarget"], "target canvas ID", nullable=True)
        tracked = root["filingLog"]
        selected = root["filingLogDestination"]
        source = tracked_id = selected_id = None
        if selected is not None:
            if not isinstance(selected, dict):
                raise TaskAPIError("incompatible filing log response: destination")
            selected_id = _filing_id(selected.get("id"), "destination canvas ID")
        if tracked is not None:
            if not isinstance(tracked, dict) or "canvasId" not in tracked:
                raise TaskAPIError("incompatible filing log response: tracked document")
            tracked_id = _filing_id(tracked.get("id"), "tracked document ID")
            source = _filing_id(tracked["canvasId"], "source canvas ID", nullable=True)
        if source and source not in (home, selected_id):
            raise TaskAPIError("canonical filing log is on an unrelated board")

        home_items = self._filing_items(home) if tracked is None or logs is None else []
        move_id = tracked_id if source and source != logs else None
        if tracked is None:
            legacy = [it for it in home_items if it["type"] == "document" and isinstance(it.get("data"), dict)
                      and it["data"].get("filingLog") is True]
            if any(type(it.get("createdAt")) is not int for it in legacy):
                raise TaskAPIError("incompatible filing log response: legacy document creation time")
            if legacy:
                move_id = min(legacy, key=lambda it: (it["createdAt"], it["id"]))["id"]
        if logs is None:
            board = self.add_filing_card(home, "board", {"title": "Logs"}, home_items, log_to_move=move_id)
            data = board.get("data")
            logs = _filing_id(data.get("childCanvasId") if isinstance(data, dict) else None, "created Logs canvas ID")
            if move_id is None:
                return None, logs, []
            items = self._filing_items(logs)
            return canonical(items, move_id), logs, items

        items = self._filing_items(logs)
        if move_id:
            card = self._filing_object("POST", f"/api/item/{move_id}/move",
                                       json={"canvasId": logs, "filingLog": True, **self._card_position(items)})
            if card.get("id") != move_id or card.get("type") != "document":
                raise TaskAPIError("incompatible filing log response: moved document")
        elif source:
            card = canonical(items, tracked_id)
        else:
            card = None
        return card, logs, items

    def update_item(self, item_id: str, data: dict) -> dict:
        return self._filing_object("PATCH", f"/api/item/{item_id}", json={"data": data, "filingLog": True})

    @staticmethod
    def _card_position(items: list[dict]) -> dict:
        """Place a card to the right of the board's cards so it covers none."""
        edges = []
        for item in items:
            if _filing_id(item.get("parentItemId"), "parent item ID", nullable=True) is not None:
                continue
            x, width = item.get("x"), item.get("w")
            try:
                if any(n is not None and (type(n) not in (int, float) or not isfinite(n)) for n in (x, width)):
                    raise ValueError
                edge = (x or 0) + (width or 240)
                if not isfinite(edge):
                    raise ValueError
            except (OverflowError, ValueError) as e:
                raise TaskAPIError("incompatible filing log response: item placement") from e
            edges.append(edge)
        right = max(edges, default=20)
        return {"x": right + 40, "y": 60}

    def add_filing_card(self, canvas_id: str, kind: str, data: dict, items: list[dict],
                        *, log_to_move: str | None = None) -> dict:
        body = {"canvasId": canvas_id, "type": kind, "w": 320, "data": data, "filingLog": True,
                **self._card_position(items)}
        if log_to_move is not None:
            body["filingLogItemId"] = log_to_move
        return self._filing_object("POST", "/api/item", json=body)

    def write_ranks(self, ranks: list[dict], moves: list[dict] | None = None) -> dict:
        """One transaction on the app's side: all of it lands or none does,
        the Inbox tasks filed by `moves` (M3.3) included."""
        body = {"ranks": ranks, **({"moves": moves} if moves else {})}
        return self._call("PUT", "/api/tasks/rank", json=body)
