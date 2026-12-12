# Archived RFCs, Plans & Legacy Role Manuals

Historical RFCs (`rfc-*.md`), landed design/migration plans, and retired legacy role manuals (`docs/archive/team/{ui,i18n,ops}.md`) are archived here for traceability after being superseded by code, deterministic scripts, and the lean 3-role team workflow (`docs/team/{PROJECT_CONTEXT,leader,dev,test}.md`).

## Current Lightweight Policy
- **Code & integration tests are the source of truth** — do not keep maintaining fossil specs in `docs/`.
- For new cross-module changes, write a **10-line pre-code boundary block** in the issue/turn summary before coding instead of a multi-thousand-line RFC:
  1. Target boundary (files/modules touched & explicitly untouched)
  2. Contract (API/schema/event/`data-testid` changes)
  3. Adversarial counter-examples (at least 3 failure/edge cases verified by tests)
