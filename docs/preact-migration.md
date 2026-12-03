# Preact migration: one screen at a time

Planned 2026-11-23. The owner chose Preact, one screen at a time (E1, E5); the
other decisions are proposals open to change in review. It carries out roadmap
decision D11 and replaces backlog items FE1 and FE2 with GitHub issues #146 to
#149 under #145. Solid 2.0 and React were weighed and set aside (E1).

The ground rules from the retired roadmap (git history) apply: one PR per item with tests, the
required checks green. A box is ticked when its acceptance test lands. No
screen is rewritten for its own sake: each move either comes before a planned
feature that rebuilds the screen anyway, or clears a file-size ceiling.

## Decisions

| #   | Question           | Decision                                                                                                                                                                                                                                                                                            |
| --- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E1  | Framework          | Preact 10 (stable). Not Preact 11 until it leaves beta. Not React: same API at about ten times the size. Not Solid 2.0: stable since 2026-11-16, agents still write 1.x code, and it needs a Babel plugin in the boot build. Revisit Solid after 2027-05.                                           |
| E2  | Build              | Add one entry per migrated screen to the [startup build](../server.js), with `jsx: 'automatic'` and `jsxImportSource: 'preact'`. Write to the gitignored `public/vendor/` next to `editor.js`. No Vite, no Babel, no second build. `preact` is exact-pinned in `dependencies`, like TipTap.         |
| E3  | Files              | Preact components are `.jsx` files under `public/js/`. A screen's entry file mounts it; everything else stays a plain `.js` module.                                                                                                                                                                 |
| E4  | State              | Hooks (`useState`, `useReducer`, `useEffect`) only. No `@preact/signals` and no `preact/compat` until a screen shows it needs them, decided in that PR.                                                                                                                                             |
| E5  | What stays vanilla | The canvas (`cards.js`, `drag.js`, `viewport.js`, `lines.js`, `tools.js`, selection, menus, clipboard, capture), TipTap (`editor.js`, `rich.js`, `document.js`) and the shared modules (`api.js`, `savequeue.js`, `state.js`, `util.js`, `focusorder.js`). Preact screens import these as they are. |
| E6  | Mixing             | A screen is either all Preact or all vanilla. No Preact islands inside canvas cards.                                                                                                                                                                                                                |
| E7  | Tests              | Components get Vitest + jsdom unit tests through `@testing-library/preact` (a dev dependency), with Vitest's esbuild set to the same JSX options. Existing Playwright specs must pass unchanged: they are the proof that the screen still behaves the same.                                         |
| E8  | Order and timing   | FE1 after V5's F2 and F3 merge (they change the focus order the page renders) and before F4 (which rebuilds the page). FE2 after DM4, AU16, AU20 and AU21, and before F8.                                                                                                                           |

## FE3 · Dialogs, when next reworked

Search, Trash and the Templates sheet move only when a feature next changes
them, in that feature's PR. Nothing is scheduled for them on their own.

## Not in this plan

- The agent add-on's page (`addons/agent/public/`). It has no build step and
  190 lines; it moves only if it grows, with its own build.
- Splitting `cards.js` and `routes.js` (backlog DM6, DM7): they stay vanilla.
- A dev watch mode. Like `editor.js` today, a change to a `.jsx` file needs a
  server restart.
