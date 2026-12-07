---
name: form-testing
version: 1
description: Systematic test ideas for forms.
when: page has a form or multiple input fields
---
- Happy path with valid data; assert the success message, redirect, or new item.
- Each required field empty, one at a time; assert a specific validation message or blocked submit.
- Format checks for email, phone, URL, number, date fields (invalid then valid).
- Boundaries: min/max length and numeric limits stated in the spec; whitespace-only; very long input.
- Special characters and unicode (quotes, <, &, emoji) should not break the page.
- Double-submit and refresh after submit should not duplicate records (only if safe to try).
- Confirm-password and dependent fields; select/radio/checkbox defaults.
