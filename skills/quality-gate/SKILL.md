---
name: quality-gate
description: Run the independent pinned Branch Breaker and The Judge reviews after manual product validation, or record the user's final approval.
argument-hint: "<feature-id> [approval or accepted UI changes]"
disable-model-invocation: true
---

Use Bash in the target Git checkout. Run `"$HOME/.local/bin/engineering-pipeline" status FEATURE` to see the checkpoint. Treat the feature ID and notes as literal, shell-quoted arguments.

When the user confirms manual product/UI validation, run `"$HOME/.local/bin/engineering-pipeline" quality-gate FEATURE --approve-ui`. Append `--note "accepted changes"` for reconciled requirements. If a new or changed revision still needs their approval, ask for it. For an interrupted gate, resume with `quality-gate FEATURE` and no approval flags.

Wait for completion, polling a backgrounded Bash task when needed. Summarize observed findings, fixes, gaps, evidence and the local report. When the state reaches await-final, show the result and ask the user for their final decision. Only after explicit final approval invoke `quality-gate FEATURE --approve-final`. The launcher runs every reviewer and fixer. Keep publication and merge decisions with the user.

If asked to validate the reviewers or fixers, execute `"$HOME/.local/bin/engineering-pipeline" models FEATURE`. Use the recorded model and effort observations for the specific sessions.

Include the path to `.specs/features/FEATURE/model-audit.md` when reporting the outcome.
