# Data and training

## What gets stored (per run)
- Requirements, site map (ARIA snapshots), generated tests, results, evidence references
- Every agent event (action/observation/intent) = a **trajectory**
- Every LLM call (role, tier, model, tokens, latency, redacted prompt/response)
- Findings with **human labels** (true_bug / false_positive / bad_test / duplicate)
- Experiment tags and config flags, for ablation studies

Credentials are never stored. Training use requires `runs.consent_training = true`: ask the owner of each site (friends, clients) before ticking it.

## What can realistically be trained
A Kaggle/Colab **T4 (16 GB)** can fine-tune a *small* open model (a few billion parameters) with QLoRA. Good narrow targets:
1. **Triage classifier**: (failure evidence, requirement) -> app_bug | bad_test | flaky | env_issue. Labels come from your thumbs up/down.
2. **Healer / locator picker**: (intent, failed locator, snapshot) -> correct element. Labels come free: heals that led to a passing step.
3. **Operator policy** (hardest): (observation, goal) -> action, distilled from successful trajectories of the large models.

Do not expect to fine-tune the 120B models on a T4. Use them as teachers: their good trajectories become training data for the small model.

## How much data
Rough guide, not a guarantee: hundreds of labelled examples for a triage classifier, a few thousand step examples for a healer, more for an operator. Variety of sites matters more than volume from one site; split train/validation **by site** to measure generalisation.

## Pipeline
1. Run Phage on many small sites (with consent), label findings in the UI.
2. `npm run export:dataset` -> JSONL + `DATASET_CARD.md`.
3. Upload to a private Kaggle dataset, fine-tune with TRL/Unsloth QLoRA, evaluate on held-out sites.
4. Serve the small model via any OpenAI-compatible endpoint and add it as a candidate in `config/llm.json` tier `fast`. Compare with the experiment table.

## Privacy checklist
- Consent per site; remove or hash emails, names, tokens in page text; no credentials in prompts (placeholders only); allow deleting a run and everything linked to it.
