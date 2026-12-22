# Optional UI reference (T42 viewer only)

This reference is optional and tied to the deferred **T42 local read-only project viewer**
prototype. Do not load it for ordinary planning, task, or review work, and do not add UI
scope or a UI gate to tasks unless the user separately approves T42 or explicitly asks
for UI acceptance guidance. T42 requires its own go/no-go, separate approval, approved
browser/test tooling and synthetic fixtures; it is not a dependency of core work and
must never become a second writable backend or require network access in required tests.

## When T42 is approved

- Use read-only projections over the store from a compact overview: navigate a task to
  blockers, related facts, decisions, review evidence and session history; support search,
  back navigation, empty, loading, error and stale states with keyboard and narrow/wide
  layouts.
- Verify no database mutation and no external traffic; prefer existing store projections
  rather than a new service or UI framework dependency.
- Record an actual browser walkthrough with synthetic data; do not make the viewer a
  dependency of normal MCP startup.

## If the user explicitly requests a UI acceptance pass on a UI-bearing task

Apply this checklist as optional guidance, not a product default or universal gate:

1. **Interactive-element inventory.** List every clickable/focusable/label-looking element
   the task ships; each is wired at this task or rendered non-interactively with a
   recorded decision. A control that looks like a button but does nothing is a defect.
2. **Behavior over presence in AC.** Assert click-through behavior and visible outcome;
   "the button exists" is not an acceptance criterion.
3. **Debounce transient failures.** Back off poll/retry loops by design; map only
   sustained failures to alarming status UI, reset on recovery.
4. **Real-browser walkthrough before merge.** Open the built app, click every control,
   compare with the visual spec, fix obvious human-visible issues. AI-only screenshot
   review of the same AI is not a human walkthrough.
5. **Fold the walkthrough into the handoff** (for example a human checklist block via
   `handoff_set`) on the last UI task; do not make the user the first integration test.

Even with approval, all other core gates (plan review, readiness, adversarial code review)
still apply; optional UI guidance never weakens them.
