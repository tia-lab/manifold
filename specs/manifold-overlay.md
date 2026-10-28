# Manifold overlay TUI (slice 1)

Status: **implemented (slice 1)**. Replaces the flat `ctx.ui.select` menu with a
real overlay shell. TUI only: no new backend, no new operations, no swarm code.

## Goal

Make `/manifold` feel like a terminal application, not a single prompt:

- persistent status header (project, identity, transport, attention, pending);
- a navigable action list with a detail line for the selected action;
- a footer with the actual keys;
- clean close/reopen around existing dialog actions.

## Non-goals (slice 1)

- Inspect / Activity / Settings tabs (slices 2-3).
- Any change to actions, permissions, config or storage.
- Copying functionality from `pi-messenger-swarm`.
- A second command or a second UI entry point.

## Reference adaptation

Patterns only, from `pi-messenger-swarm` (MIT), no code import:

- `ctx.ui.custom(..., { overlay: true })` and a `Component & Focusable`.
- status/header, body, separator, footer layout;
- cached render by width, `tui.requestRender()`;
- a pure render module tested at multiple widths.

Not copied: swarm store, actions, feed, channels, config auto-register, snapshot,
mentions, harness, or the 799-line component monolith.

## Host contract (verified)

- Pi 1.4.0 / `@earendil-works/pi-tui` 1.4.0.
- `ctx.ui.custom<T>(factory, { overlay?: boolean; overlayOptions?; onHandle? })`.
- `Component.render(width)`, optional `handleInput(data)`; `Focusable.focused`.
- `TUI.requestRender(force?)`, `TUI.terminal`.
- `truncateToWidth`, `visibleWidth`, `matchesKey`.

## Design

`src/tui/overlay.ts`:

- `showManifoldOverlay(ctx, view: () => MenuView): Promise<MenuAction | undefined>`.
  Uses `ctx.ui.custom` when available; otherwise falls back to the existing
  `showManifoldMenu` select prompt (RPC/tests).
- `ManifoldOverlay implements Component, Focusable`:
  - `render(width)` → pure `renderOverlay(view, width, selected, theme)`;
  - `handleInput`: up/down/j/k, Enter, Esc/q, r refresh;
  - selection clamped to `view.items.length`;
  - 1 s refresh timer rebuilds the view; `unref()`; cleared in `dispose()`;
  - `invalidate()` clears the width cache;
  - `done` is called once (closed guard).
- Render: title, status lines, separator, item rows (`>` marker + label + hint),
  selected detail, footer keys. Every line `truncateToWidth`; height capped to
  `min(lines, (terminal.rows ?? 40) - 2)`.
- Selection is clamped after every refresh, so a shrinking action list cannot
  point past the end.
- `done` is guarded single-shot; `dispose()` clears the timer; the timer is
  `unref()`-ed so it cannot keep the process alive.
- Overlay options: `width: '92%', maxHeight: '85%', margin: 1`.

Integration: `src/extension.ts` `openTui` swaps `showManifoldMenu(ctx, view)`
for `showManifoldOverlay(ctx, () => menuView(rootOf(ctx)))`. The existing loop
(action → run → reopen) and `/manifold <verb>` remain unchanged. Dialog actions
(activate/rebind/reconcile/release) close the overlay, run, then the loop reopens.

## Tests

`tests/tui-overlay.test.ts`:

- pure render: title, status, items, selected marker, hint, footer; every line
  fits width 40/80/120;
- selection moves and clamps; Enter returns the action; Esc/q return undefined;
- `done` called once;
- fallback to `ctx.ui.select` when `ui.custom` is absent;
- view refresh does not throw on an empty item list.

Existing `tests/boundaries.test.ts` continues through the fallback (its fake has
`select`, no `custom`).

## Acceptance

- `npm run check` and `npm test` pass.
- `/manifold` in TUI opens the overlay; non-TUI still notifies.
- No action semantics change; no new ops; no permissions change.

## Fast review gate

Approve only if: TUI-only, no functionality copied, fallback intact, timer and
`done` are single-shot, width/height safe, existing tests untouched in behaviour,
and the shell stays under the 700-line rule.

## Implementation

- `src/tui/overlay.ts` — `showManifoldOverlay`, `ManifoldOverlay` and the pure
  `renderOverlay`. Uses `ctx.ui.custom({ overlay: true })`, falls back to the
  select menu when the host has no `custom`. Every line is a bordered row padded to
  the exact overlay width, so the underlying UI cannot show through.
- `src/extension.ts` — `openTui` builds the view from a factory and keeps the
  existing action → run → reopen loop; all `/manifold <verb>` paths unchanged.
- `tests/tui-overlay.test.ts` — width safety, selection, Enter/Esc, single-shot
  close, empty view, select fallback.
- Known slice-1 limitation: no Inspect/Activity/Settings tabs yet; the selected
  action's detail is one line. No live visual test was run.

## Review record

- 2026-10-28 semantic gate: approved with guards — single-shot `done`, timer
  `unref` + `dispose`, `terminal.rows` fallback, selection clamp after refresh,
  select fallback when `ui.custom` is unavailable, no action/dialog nesting
  (close → run → reopen). TUI-only; no swarm code copied.
