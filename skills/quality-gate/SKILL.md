---
name: quality-gate
description: Run the independent pinned Branch Breaker and The Judge reviews after manual product validation, or record the user's final approval.
argument-hint: "<feature-id> [approval or accepted UI changes]"
disable-model-invocation: true
hooks:
  UserPromptSubmit:
    - hooks:
        - type: command
          command: '"$HOME/.local/bin/engineering-pipeline" claude-hook'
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

For every launch, including a plain-text reply that requests edits or approves a phase, keep this chat with the worker until it reaches a checkpoint. Finish any checkout preparation in a separate Bash call. Launch once with Bash (`run_in_background: true`) and a description naming the feature. Take the exact output path from that launch's Bash result. Immediately run `"$HOME/.local/bin/engineering-pipeline" claude-progress ${CLAUDE_SESSION_ID} 'BASH_OUTPUT_PATH'` in a separate foreground Bash call, substituting the shell-quoted literal path. This attaches the new task even after a previous phase ended. If the launcher ran in the foreground, use its result directly.

While the watcher reports `Pipeline progress · running`, repeat the short foreground check. In ordinary chat messages, tell the user when a phase starts, what the worker is checking or changing, and any issue it reports. Skip duplicate heartbeats. If a check loses its attachment, repeat it with the exact output path from this launch and keep following the existing worker. At `Pipeline progress · ended`, read the result and bring the blocker, approval question or final result back to the user here. A background-task notification by itself is insufficient to end the turn.

Use the saved checkpoint from `status FEATURE` to choose the question in the main chat, including when replying to a previous report. If the runner reports a stale proposal, explain that the revision needs a fresh review.

At `needs-human`, name the blocked stage and tell the user exactly which checks, evidence, clarification or decision are missing. Use the saved blocker and, when needed, the corresponding stage report. Ask only for the input that will unblock the run. Confirmed findings can be summarized for context. Keep repair choices, suggested repair replies and repair commands out of this checkpoint. Exit code 2 is the expected signal for this pause. When the user supplies the missing input and approves a fresh quality review, include their evidence or decision in the `--approve-ui --note` handoff.

At `await-fixes`, show the current proposal's IDs, severity, evidence and expected behavior. In the same reply that announces this checkpoint, end with the runner's “Repair question” verbatim and wait for the user's answer. A request to leave repairs pending during a run keeps the proposal unapproved and still gets the question at handoff. If the user then chooses none, acknowledge their choice. Only after the user explicitly approves findings in this proposal, invoke `quality-gate FEATURE --approve-fixes --finding ID`, repeating `--finding` for each approved ID. Use `--approve-fixes` alone only if the user expressly approves every finding in the proposal. Approval of the UI, a previous repair, or a request to resume does not approve this proposal. New or remaining findings return to this decision checkpoint.

Summarize observed findings, fixes, gaps, evidence and the local report. When the state reaches `await-final`, show the result and ask the user for their final decision. Only after explicit final approval invoke `quality-gate FEATURE --approve-final`. The launcher runs every reviewer and fixer. Keep publication and merge decisions with the user.

If asked to validate the reviewers or fixers, execute `"$HOME/.local/bin/engineering-pipeline" models FEATURE`. Use the recorded model and effort observations for the specific sessions.

Include the path to `.specs/features/FEATURE/model-audit.md` when reporting the outcome.
