# Benchmarks

One JSON file per real site, e.g. `my-todo-app.json`:

```json
{
  "name": "my-todo-app",
  "url": "https://example.com",
  "specPath": "benchmarks/specs/my-todo-app.md",
  "roles": ["user"],
  "plantedBugs": [
    { "id": "B1", "description": "Counter shows one less than actual items", "requirementId": "R7", "how": "add 3 items, counter shows 2" },
    { "id": "B2", "description": "Empty title is accepted", "requirementId": "R3", "how": "submit the form empty" }
  ]
}
```

Credentials are NOT stored here. The eval runner asks for them at start and keeps them in memory.

How to plant bugs in your own app: deploy a second copy (or a branch) with deliberate defects, keep a list, and use it as the benchmark. Keep the clean version as a control: detections there are false positives.

For sites you cannot modify (friends' sites), omit `plantedBugs` and rely on human labels in the report UI (precision, false-positive rate).
