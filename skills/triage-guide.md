---
name: triage-guide
version: 1
description: How to decide if a failure is an app bug or a bad test.
when: always loaded for triage
---
- Quote the requirement and the observed behaviour side by side. If they contradict, app_bug.
- Console errors, 5xx responses or error text on the page that the requirement does not expect strengthen app_bug.
- If the test depended on data it created itself and that step failed first, suspect bad_test.
- Timeouts, DNS/TLS errors, bot-protection pages: env_issue.
- Severity: critical = blocks login or core flow or loses data; major = feature broken; minor = cosmetic/wording; info = suggestion.
- When unsure, choose lower confidence, not a stronger verdict.
