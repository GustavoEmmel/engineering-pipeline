---
name: quality-gate
description: Run the independent pinned Branch Breaker and The Judge reviews after manual product validation, or record the user's final approval.
argument-hint: "<feature-id> [approval or accepted UI changes]"
disable-model-invocation: true
hooks:
  PreToolUse:
    - matcher: Bash
      hooks:
        - type: command
          command: '"$HOME/.local/bin/engineering-pipeline" claude-hook'
  PostToolUse:
    - matcher: Bash
      hooks:
        - type: command
          command: '"$HOME/.local/bin/engineering-pipeline" claude-hook'
  Stop:
    - hooks:
        - type: command
          command: '"$HOME/.local/bin/engineering-pipeline" claude-hook'
---

Use Bash in the target Git checkout. Run `"$HOME/.local/bin/engineering-pipeline" status FEATURE` to see the checkpoint. Treat the feature ID and notes as literal, shell-quoted arguments.

When the user confirms manual product/UI validation, run `"$HOME/.local/bin/engineering-pipeline" quality-gate FEATURE --approve-ui`. Append `--note "accepted changes"` for reconciled requirements. If a new or changed revision still needs their approval, ask for it. For an interrupted gate, resume with `quality-gate FEATURE` and no approval flags.

Start the launcher once with Bash (`run_in_background: true`) and a description that names the feature. Immediately call `"$HOME/.local/bin/engineering-pipeline" claude-progress ${CLAUDE_SESSION_ID}` in a separate foreground Bash call. Claude Code displays each new batch of worker updates in this chat. Repeat that exact short call while it reports `Pipeline progress · running`. When it reports `Pipeline progress · ended`, read the final checkpoint and respond to it. If the hooks are disabled and the watcher has no attached task, read the Bash task's output file between short waits until it exits. A foreground launcher returns its result directly.

At `await-fixes`, show the newest findings with their IDs, severity, evidence, and expected behavior. Ask which to fix. Only after the user explicitly approves the findings in this proposal, invoke `quality-gate FEATURE --approve-fixes --finding ID`, repeating `--finding` for each approved ID. Use `--approve-fixes` alone only if the user expressly approves every finding in the proposal. Approval of the UI, a previous repair, or a request to resume does not approve this proposal. New or remaining findings return to this decision checkpoint.

Summarize observed findings, fixes, gaps, evidence and the local report. When the state reaches `await-final`, show the result and ask the user for their final decision. Only after explicit final approval invoke `quality-gate FEATURE --approve-final`. The launcher runs every reviewer and fixer. Keep publication and merge decisions with the user.

If asked to validate the reviewers or fixers, execute `"$HOME/.local/bin/engineering-pipeline" models FEATURE`. Use the recorded model and effort observations for the specific sessions.

Include the path to `.specs/features/FEATURE/model-audit.md` when reporting the outcome.
