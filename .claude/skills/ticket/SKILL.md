---
name: ticket
description: Grill the owner about a feature or bug until every decision is settled, then file it as ready-for-agent GitHub issues placed in the milaclone Project. Use when the owner invokes /ticket with an idea, a bug, or one or more existing issue numbers.
disable-model-invocation: true
---

# Ticket

Turn an idea, a bug or an existing issue into tickets an agent can build
without asking anything. The owner is present for this session and absent for
the build, so every question gets asked now.

Read `docs/agents/issue-tracker.md` first: it has the `gh` commands for
issues, sub-issues and blockers, and this repo's Project and label rules.

## 1. Gather

- Issue numbers as the argument: read each body, its comments, parent and any
  planning doc it links (`docs/*.md`), including that doc's decisions table.
  Several numbers are one session when they share a parent or a module.
- Free text: search open issues for the same work before going further.
- A bug: reproduce it or find where it happens. A bug ticket describes
  something seen, never a guess from reading code (`CONTRIBUTING.md`, rule 6).
- Read the code the work touches and the nearest `CLAUDE.md`.

## 2. Grill

Call the Skill tool for `mattpocock-skills:grilling` and
`mattpocock-skills:domain-modeling`.

- `domain-modeling` writes `GLOSSARY.md` and ADRs as terms settle. Lease a
  Treehouse worktree before the first write and make those edits there, on a
  `docs/ticket-<slug>` branch (step 7 ships it).
- When a decision has real alternatives, offer two or three approaches with
  the trade-off and your pick. This is the only place ideas get compared; the
  build does not revisit them.
- Stop when an agent could build every ticket without guessing.
- A question the owner defers becomes its own issue: `needs-decision` plus a
  type label, no `ready-for-agent`, not a sub-issue, linked from the parent's
  body. It blocks only the tickets that can't be built without the answer.

## 3. Slice

- One ticket is one PR and one agent session: a thin path through every
  layer it needs (schema, API, UI, tests) that can be checked on its own.
- Small work is one ticket. Don't invent an epic for it.
- Work that needs several tickets gets a parent issue holding the goal and
  the shared decisions: the issue's existing parent, else the issue itself,
  else a new one. The tickets are its sub-issues.
- **File ceilings.** A code or test file the work must add lines to, that is
  within 20 lines of its ceiling (`.oxlintrc.json`, or 400 when unlisted),
  is split first in its own ticket. If an open issue already covers that
  split, block on it and don't file another. A change that adds no lines
  needs no split.
- A mechanical change that touches the whole codebase at once (a renamed
  field, a retyped shared function) can't be one thin slice. Sequence it as
  expand, migrate in batches, contract.
- Each ticket names the tickets that block it.

End the grilling by showing the breakdown as a numbered list (title, blocked
by, what it delivers) and asking whether any ticket should be split or
merged. Skip the question when there is one ticket.

## 4. Draft

One body per ticket:

```markdown
## What to build

The behaviour this ticket makes work, from the user's side.

## Decisions

Each settled answer in one line, with the ADR number when one was written.

## Acceptance criteria

- [ ] A check, and the test that proves it (`node --test`, Vitest or Playwright)

## Out of scope

What an agent might add and must not.
```

- Decisions state contracts: field shapes, route bodies, rules, edge cases.
  They don't list edits. Name modules and interfaces, never line numbers.
- A body past about 600 words is two tickets, or is telling the agent how to
  write the code. Split it or trim it.
- Blockers are native links, not a body section. Refer to a sibling not yet
  filed by title and fill in its number at publish.
- Titles: keep an existing ID (`F2.1 …`, `AU14 …`); new work needs none.
  Retitle an existing issue only when its title names a fix that the grilling
  changed.
- Labels: a ticket gets `bug` or `enhancement` (a refactor is
  `enhancement`), one `risk:*` label from the modules it touches, and
  `ready-for-agent`. A parent gets the type label only.

## 5. Place

Show the Project's Now and Next
(`gh project item-list 2 --owner ellshep --limit 200 --format json`) and ask
where this work goes: Status, and the item it follows. Lead with your
recommendation.

- Now is for work the owner is starting today. Default to Next or Later.
- Tickets sit directly under their parent's row, in blocker order.
- Project order guides the owner; it does not stop a run. If the owner says
  the work must wait for other work, add a blocked-by link as well.

## 6. Confirm, then publish

Show every draft with its labels, blockers and placement. Publish only after
the owner approves.

- Create the parent first, then blockers before the tickets they block.
- An existing issue is edited in place (`gh issue edit <n> --body-file …`).
  Keep its labels and add the missing ones.
- Set sub-issue and blocked-by links as `issue-tracker.md` describes.
- Set each issue's Project Status by its URL:
  `gh project item-edit 2 --owner ellshep --url <issue url> --field Status --value Next`.
  New issues are added to the Project automatically; if the edit says the
  item isn't there yet, run `gh project item-add 2 --owner ellshep --url <issue url>`
  and ignore "Content already exists", then edit again.
- Order it with the `updateProjectV2ItemPosition` GraphQL mutation
  (`projectId` from `gh project view 2 --owner ellshep --format json`,
  `itemId` and `afterId` from `gh project item-list`; leave `afterId` out
  for the top).

## 7. Ship the doc changes

On the step 2 branch, or a new one if nothing was written yet:

- Delete each ticketed work item from its planning doc; the issue is now its
  spec. Fix the parent issue's body if it pointed at that section. Delete
  the doc when its last work item goes.
- Ship with `no-mistakes axi run --skip test` (docs only).

Skip this step when no file changed. End by listing the issue links and, if
there was one, the PR.
