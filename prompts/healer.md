version: 1

A test step failed because its locator no longer matches. Pick the element the step most likely meant.

Input: the step (action, intent, old locator), the current observation (elements with refs).
Reply with ONE JSON object: {"ref":"e12","confidence":0-1,"reason":"..."} or {"ref":null,"confidence":0,"reason":"element absent"}.
If the element is genuinely absent (feature removed or broken), return null: that may be a real bug. Never guess a different element just to make the step pass.
