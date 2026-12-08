---
name: assertion-writing
version: 2
description: Writing assertions that are meaningful and not brittle.
when: always loaded for the planner
---
- Assert user-visible outcomes: text shown in the page body / ARIA snapshot, element visible/hidden, URL, counts. Not CSS classes or internal ids.
- Never assert the browser tab `<title>` metadata string using `assert{kind: "text"}`; `text` assertions check visible body/element text, not `document.title`. Use visible headings/controls or `assert{kind: "url"}` instead.
- Use `contains` for messages unless the spec gives exact wording; use `equals` only for exact text in the spec.
- One behaviour per test; two or three assertions at most.
- Assert the *absence* of errors only after asserting something positive happened.
- Do not assert on data that changes (timestamps, random ids, counters not defined by the spec).
