"""milaclone's task API (docs/task-api.md): creates tasks for the ingest
pipeline, reads the focus order and writes the nightly ranking."""

from __future__ import annotations

from collections import Counter

import httpx

from .extract import ExtractedTask


class TaskAPIError(Exception):
    pass


TAGS_MAX = 100  # the most used ones, so the prompt and schema stay small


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

    def filing_log(self) -> tuple[dict | None, str, list[dict]]:
        """Return the original log, destination canvas ID, and items for placement."""
        def created(item):
            return item["createdAt"], item["id"]

        def marked(items):
            return min((it for it in items if it.get("type") == "document"
                        and isinstance(it.get("data"), dict) and it["data"].get("filingLog") is True),
                       key=created, default=None)

        root = self._call("GET", "/api/root", params={"filingLog": "true"})
        home = root["rootCanvasId"]
        tracked = root.get("filingLog")
        destination = root.get("filingLogDestination")
        source = tracked["canvasId"] if tracked else None
        source_items = []
        card = None
        if source:
            source_items = self._call("GET", f"/api/canvas/{source}").get("items", [])
            card = next((it for it in source_items if it["id"] == tracked["id"] and it["type"] == "document"), None)
            if card is None:
                raise TaskAPIError("canonical filing log is unavailable")
            if not tracked["agentAccess"]:
                return card, source, source_items

        sticky = destination and (not destination["agentAccess"] or
                                  (destination["title"] == "Logs" and destination["parentCanvasId"] == home))
        home_items = source_items if source == home else []
        if source != home and (not tracked or not sticky):
            home_items = self._call("GET", f"/api/canvas/{home}").get("items", [])
        board = None
        if sticky:
            logs = destination["id"]
        else:
            board = min((it for it in home_items if it.get("type") == "board" and it.get("_childTitle") == "Logs"),
                        key=created, default=None)
            if board and board.get("_childAgentAccess"):
                logs = board["data"]["childCanvasId"]
            else:
                logs = self.add_filing_card(home, "board", {"title": "Logs"}, home_items)["data"]["childCanvasId"]
                board = None

        items = source_items if source == logs else self._call("GET", f"/api/canvas/{logs}").get("items", [])
        if not tracked:
            card = marked(home_items) or marked(items)
        remember = not tracked and card and card["canvasId"] == logs
        if board or remember:
            body = {"filingLog": True}
            if remember:
                body["filingLogItemId"] = card["id"]
            self._call("PATCH", f"/api/canvas/{logs}", json=body)
        if card and card["canvasId"] != logs:
            card = self._call("POST", f"/api/item/{card['id']}/move",
                              json={"canvasId": logs, "filingLog": True, **self._card_position(items)})
        return card, logs, items

    def update_item(self, item_id: str, data: dict) -> dict:
        return self._call("PATCH", f"/api/item/{item_id}", json={"data": data})

    @staticmethod
    def _card_position(items: list[dict]) -> dict:
        """Place a card to the right of the board's cards so it covers none."""
        right = max(((it.get("x") or 0) + (it.get("w") or 240) for it in items if not it.get("parentItemId")),
                    default=20)
        return {"x": right + 40, "y": 60}

    def add_filing_card(self, canvas_id: str, kind: str, data: dict, items: list[dict]) -> dict:
        return self._call("POST", "/api/item", json={"canvasId": canvas_id, "type": kind, "w": 320,
                                                      "data": data, "filingLog": True, **self._card_position(items)})

    def write_ranks(self, ranks: list[dict], moves: list[dict] | None = None) -> dict:
        """One transaction on the app's side: all of it lands or none does,
        the Inbox tasks filed by `moves` (M3.3) included."""
        body = {"ranks": ranks, **({"moves": moves} if moves else {})}
        return self._call("PUT", "/api/tasks/rank", json=body)
