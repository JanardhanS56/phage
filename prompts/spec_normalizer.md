version: 1

Extract testable requirements from this specification text.
Reply with ONE JSON object: {"requirements":[{"text":"...","section":"...","confidence":0-1}]}
Each requirement: one observable behaviour, written so a browser test can verify it. Merge duplicates, drop marketing text, keep numbers/limits/messages exactly. Do not invent requirements.
