# Focus redesign: task fields, four bands, done history, filters

Planned 2026-11-22 with the owner, from mockups made that day. It settles
backlog item V5 and decision N22 in `docs/next-phases.md`, and replaces N2, the
Stale mode in M2.3 and the Filed mode in M3.3. Where this plan and
`docs/next-phases.md` disagree, this plan is the newer decision.

The work items are GitHub issues under #122: F2 to F8 are #123 to #133, each
with its spec and acceptance criteria. F1 shipped and is recorded below.

The ground rules from the retired roadmap (git history) apply: one PR per item with tests, the
required checks green, core never imports from `addons/`. A box is ticked when
its acceptance test lands.

## Mockups

In `docs/screenshots/focus-redesign/`. They are static, dark theme only, with
sample data; light theme uses the same tokens the pages have today. Where a
mockup and this text disagree, the text wins.

| File                                         | Shows                                                | Issue            |
| -------------------------------------------- | ---------------------------------------------------- | ---------------- |
| `three.png`, `three-phone.png`               | The three with the Done today and Queue edge links   | #125             |
| `queue.png`                                  | Queue with the row menu open, Complete mid-hold      | #126, #127       |
| `queue-phone-menu.png`                       | Phone Queue with the row menu as a bottom sheet      | #127             |
| `done-today.png`, `done-today-phone.png`     | Done today with one set-aside (stale) task           | #128, #129       |
| `done-earlier.png`, `done-earlier-phone.png` | The history above Done today                         | #128             |
| `canvas-filter.png`                          | The canvas with the Filter panel open on To-dos      | #130             |
| `quicknotes-home.png`, `quicknotes-all.png`  | Quick notes: Focus link, quick filters, rank numbers | #131, #132, #133 |

## Decisions

| #   | Question              | Decision                                                                                                                                                                                                                                              |
| --- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | Order                 | F1–F3 come after the board agents (AG1) and before the watch app (M4), so the watch and the digest are built once against the final fields. F4–F8 come after M5                                                                                       |
| R2  | Task state            | One `status` field: `open`, `done` or `stale`. It replaces `done` and `stale`, so a task is never both. No `deleted` state: a deleted task leaves its list, as now                                                                                    |
| R3  | When and why          | `statusAt` (ms) is when the task entered its status; `statusReason` is why (the stale rule's reason). The server stamps `statusAt` whenever a write changes `status`. Not `updatedAt`: an edit or a star must not move it                             |
| R4  | The owner's ordering  | `place: { band, order }`, band `top` or `bottom`. It replaces `focusOrder`. Only the owner's actions write it                                                                                                                                         |
| R5  | The ranker's ordering | `rank: { score, reason, at }`. It replaces `rankScore`, `rankReason` and `rankedAt`. `rankNudge` and `RANK_NUDGE` are removed. Only the ranking service writes it                                                                                     |
| R6  | Moves                 | A grouped [last-move record](task-api.md#move-history) replaces the flat fields stored on the task                                                                                                                                                    |
| R7  | Other fields          | Unchanged: `id`, `text`, `starred`, `due`, `tags`, `note`, `noteStyle`, `createdAt`, `indent`, `source`, `importId`                                                                                                                                   |
| R8  | Focus order           | Four bands, replacing N2's tiers: **due now** (overdue, most overdue first, then due today) → **yours** (`place.band` `top`, by `order`) → **everything else** → **sent to bottom** (`place.band` `bottom`, by `order`)                               |
| R9  | Everything else       | By `rank.score`, highest first. Unscored tasks follow: due soonest, then starred, then oldest. The model only ever orders this band                                                                                                                   |
| R10 | Dragging              | A drag places the dragged task only, into the "yours" band at the drop position. Dropped below the last placed task, it becomes the last of "yours". Due-now tasks cannot be dragged or dropped above                                                 |
| R11 | Send to               | **The three**: first in "yours". Disabled while three or more tasks are due now. **Top of queue**: directly after the current three; an unplaced task in the three is placed too, to hold its spot. **Bottom**: last of the bottom band               |
| R12 | Reset order           | Clears every `place`                                                                                                                                                                                                                                  |
| R13 | Focus page shape      | One vertical stack, no modes and no mode switch: Done earlier, Done today, the three, the Queue. It opens on the three. Pulling down shows Done today and snaps there; older history scrolls freely. The Queue repeats the three at its top           |
| R14 | Done history          | Tasks with `status` `done` or `stale`, by `statusAt` day in `TASK_TZ`: Today, Yesterday, Earlier this week, Earlier this month, then one section per month. Only tasks with a recorded `statusAt` appear.                                             |
| R15 | Stale rule            | As planned in M2.3, fixed, never the model's call: more than 30 days old with no upcoming due date and not starred, or more than 14 days overdue. Age counts from the later of `createdAt` and `statusAt`, so a put-back task gets a fresh 30 days    |
| R16 | Stale in the history  | In the same timeline as done tasks, on the day it was set aside. Marked so it can't read as finished: an amber icon, full-strength text and its age ("34 days overdue", "Added 3 months ago"). The heading counts them apart ("8 done · 1 set aside") |
| R17 | Acting on a stale row | **Put back** (a tap): `status` `open`, placed at the top of the queue. **Complete** and **Delete**: press and hold                                                                                                                                    |
| R18 | Row menu              | Send to the three, top of queue, bottom of queue; Add or Remove star; Complete; Delete. A bottom sheet on a phone. Due-now rows get the menu without the three send actions                                                                           |
| R19 | Hold                  | Complete and Delete in the row menu and on a stale row need a hold of the same length as the done ring (`HOLD_MS`). The row fills as it is held; letting go early cancels                                                                             |
| R20 | Deleting a task       | Removes it from its list. A "Deleted · Undo" toast puts it back. No trash for single tasks                                                                                                                                                            |
| R21 | Boards view           | Not built. Seeing tasks in board context is the canvas with a filter (F7); seeing every list at once is Quick notes (F8)                                                                                                                              |
| R22 | Canvas filter         | In the existing **Filter** button's panel: Everything, To-dos or Notes. To-dos adds search over task text and tags, Due (Any, Overdue, Today, This week), Starred, Hide done, and tag chips. The label filter keeps its place in the panel            |
| R23 | What a filter hides   | Cards of other types are hidden. Board cards always stay and show their matching count ("4 open tasks"); a board with none fades. Inside a to-do card, tasks that don't match are hidden; a list with no match fades and keeps its place              |
| R24 | Filter lifetime       | Stays on while moving between boards (today `openCanvas` resets the label filter; this filter is not reset). Not saved: a reload clears it                                                                                                            |
| R25 | Rank numbers          | Quick notes shows each open task's focus rank as a small number inside its checkbox circle. It is the true rank across all lists, also while a filter is on (so 2, 5, 9). Three digits widen the circle into a pill                                   |
| R26 | Nightly filing        | No Filed mode. Each nightly run writes a detailed filing log the owner and the Home orchestrator (W4) can read: every Inbox task it considered, the decision and the reason. "Back to Inbox" moves to the row menu                                    |

## F1 · One status field

- [x] **F1.1 `status`, `statusAt`, `statusReason`.** `tasklist.js` implements
      R2 and R3. See the [Task API reference](task-api.md#task-fields) for the
      fields and token-authenticated endpoints.
  - At boot, the status migration looks for tasks with a `done` or `stale` key
    in live and trashed to-do cards. It takes a `VACUUM INTO` snapshot named
    `board.pre-status-<timestamp>.db` in the data directory before rewriting
    the affected rows in one transaction. A truthy `done` becomes `done` with
    `statusAt: null` because the completion time is unknown. Other affected
    tasks become `open`. The migration removes both old keys, skips invalid
    task lists and leaves everything else alone. With no affected rows, it
    skips both the snapshot and the rewrite.
  - Reload open tabs after deploying F1. `PATCH /api/item/:id` uses `status`
    for to-do tasks and ignores `done` and `stale` flags. `POST /api/item`
    accepts legacy `done` when creating to-do cards from imports. An explicit
    `status` takes precedence, and imported completed tasks start with
    `statusAt: null`. Both board writes reject invalid `status` values and
    ignore client-supplied `statusAt` and `statusReason`.
  - Markdown export writes `- [x]` for completed tasks and `- [ ]` for open
    and stale tasks. Import reads unchecked rows as open.
  - See the [migration tests](../test/taskstatus.test.js) and the [board save
    tests](../test/board-tasks.api.test.js), which cover concurrent text and status edits.

## Not in this plan

- A Boards view or page (R21).
- Rank numbers or new styling on canvas to-do cards.
- A trash for single tasks, or a `deleted` status (R2, R20).
- Live updates on the focus page (still in the `docs/next-phases.md` backlog).
