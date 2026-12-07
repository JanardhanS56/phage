---
name: assertion-writing
version: 1
description: Writing assertions that are meaningful and not brittle.
when: always loaded for the planner
---
- Assert user-visible outcomes: text shown, element visible/hidden, URL, counts. Not CSS classes or internal ids.
- Use `contains` for messages unless the spec gives exact wording; use `equals` only for exact text in the spec.
- One behaviour per test; two or three assertions at most.
- Assert the *absence* of errors only after asserting something positive happened.
- Do not assert on data that changes (timestamps, random ids, counters not defined by the spec).
