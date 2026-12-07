---
name: spa-navigation
version: 1
description: Handling single-page apps and dynamic content.
when: URL changes without full page load, or content loads asynchronously
---
- After clicking, wait for a visible change (text, URL, or element) instead of a fixed delay.
- Treat route changes as page visits for the site map; record the final URL.
- Loading spinners and skeletons: wait until they disappear before asserting.
- Modals/dialogs: interact inside the dialog role; close with its button or Escape and assert it is gone.
- Infinite lists: scroll a bounded number of times; assert count increases, do not scroll forever.
