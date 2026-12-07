---
name: persistence-testing
version: 1
description: Testing that state survives (or correctly resets on) reload and navigation.
when: the site has client-side state: carts, orders, profile, settings, todo lists, saved items, theme or language toggles
---
- For each state-changing feature: perform the change, assert it shows, reload the page, assert the same state is still shown.
- Test the "empty" state: remove/clear everything, reload, and assert it stays empty (sample/default data must not reappear unless the spec says so).
- Navigate away and back (and use browser back) and assert state is unchanged.
- If state is stored in localStorage, it must survive reload but not leak between roles/logins.
- Only run destructive variants on data the test created itself, or ask the user first.
