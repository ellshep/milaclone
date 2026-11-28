---
name: ticket
description: Grill the owner about a feature or bug until every decision is settled, then file it as ready-for-agent GitHub issues placed in the milaclone Project. Use when the owner invokes /ticket with an idea, a bug, or an existing issue number.
disable-model-invocation: true
---

# Ticket

Turn an idea, a bug or an existing issue into tickets an agent can build
without asking anything. The owner is present for this session and absent for
the build, so every question gets asked now.

Read `docs/agents/issue-tracker.md` first: it has the `gh` commands for
issues, sub-issues and blockers, and this repo's Project and label rules.

## 1. Gather

- An issue number as the argument: read its body, comments, parent and any
  planning doc it links (`docs/*.md`), including that doc's decisions table.
- Free text: search open issues for the same work before going further.
- A bug: reproduce it or find where it happens. A bug ticket describes
  something seen, never a guess from reading code (`CONTRIBUTING.md`, rule 6).
- Read the code the work touches and the nearest `CLAUDE.md`.

## 2. Grill

Call the Skill tool for `grilling` and for `domain-modeling`.

- When a decision has real alternatives, offer two or three approaches with
  the trade-off and your pick. This is the only place ideas get compared; the
  build does not revisit them.
- Stop when an agent could build every ticket without guessing. A question
  the owner defers becomes its own issue labelled `needs-decision`, and
  blocks the tickets that depend on it.

## 3. Slice

- One ticket is one PR and one agent session: a thin path through every
  layer it needs (schema, API, UI, tests) that can be checked on its own.
- Prefactoring comes first, as its own ticket. A file near its line ceiling
  (`.oxlintrc.json`) gets split before the feature lands in it.
- Each ticket lists the tickets that block it.
- Small work is one ticket. Don't invent an epic for it.
- Work that needs several tickets gets a parent issue: the existing issue
  when there is one, otherwise a new one holding the goal and the shared
  decisions. The tickets are its sub-issues.
- A mechanical change that touches the whole codebase at once (a renamed
  field, a retyped shared function) can't be one thin slice. Sequence it as
  expand, migrate in batches, contract: add the new form beside the old,
  move callers over a batch per ticket, then delete the old form last.

Show the breakdown as a numbered list (title, blocked by, what it delivers)
and ask whether any ticket should be split or merged before drafting bodies.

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

Name modules and interfaces, not line numbers. Keep a planning-doc ID in the
title when the work has one (`F2.1 …`).

Pick the risk label from the modules touched (rule in `issue-tracker.md`).

## 5. Place

Show the Project's Now and Next
(`gh project item-list 2 --owner ellshep --limit 200 --format json`) and ask
where this work goes: Status, the item it follows, and its parent epic if
any. Lead with your recommendation.

## 6. Confirm, then publish

Show every draft with its labels, blockers and placement. Publish only after
the owner approves.

- Create the parent first, then blockers before the tickets they block, each ticket with `bug` or `enhancement`, one `risk:*` label
  and `ready-for-agent`.
- An existing issue is edited in place (`gh issue edit <n> --body-file …`),
  or becomes the parent when the work was split.
- Set sub-issue and blocked-by links as `issue-tracker.md` describes.
- Add each issue to the Project and set its Status
  (`gh project item-add`, then `gh project item-edit`; ids come from
  `gh project view 2 --owner ellshep --format json` and
  `gh project field-list 2 --owner ellshep --format json`). Order it with the
  `updateProjectV2ItemPosition` GraphQL mutation (`itemId`, `afterId`).

## 7. Ship the doc changes

If the session wrote `GLOSSARY.md` or an ADR, or the ticket replaced a work
item in a planning doc, put those edits on a branch in a Treehouse worktree:

- Delete the work item from the planning doc; the issue is now its spec.
  Delete the doc when its last work item goes.
- Ship with `no-mistakes axi run --skip test` (docs only).

End by listing the issue links and, if there was one, the PR.
