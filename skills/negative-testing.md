---
name: negative-testing
version: 1
description: Ideas for tests that should fail gracefully.
when: planning tests for any requirement with rules, limits, permissions or validation
---
- For every rule, test one case just outside it.
- Access control: open a protected URL directly while logged out; try another role's page.
- Unknown URL shows a sensible 404 page, not a blank screen or stack trace.
- Back/forward and refresh in the middle of a flow keep a sane state.
- Disabled buttons stay disabled until the form is valid.
- Errors must be user-readable (no raw exceptions, no "undefined", no "[object Object]").
