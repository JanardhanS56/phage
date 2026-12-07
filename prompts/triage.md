version: 1

A browser test failed, and failed again on rerun. Decide why.

Input: requirement, test (steps with intents), failed step and error, page observation at failure, console/network errors, relevant skills.
Reply with ONE JSON object:
{"verdict":"app_bug|bad_test|env_issue","severity":"critical|major|minor|info","confidence":0-1,"title":"...","explanation":"1-3 sentences","evidence":["..."]}

- app_bug: the page contradicts the requirement or shows errors, broken behaviour, wrong data.
- bad_test: the test asserts something the requirement does not say, uses wrong data, or misreads the UI.
- env_issue: network failure, timeouts, blocked by bot protection, third-party outage.
Be conservative: if evidence is weak, lower confidence rather than claiming a bug.
