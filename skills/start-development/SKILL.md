---
name: start-development
description: Start or resume a feature in the pinned TLC development pipeline. Plan and create tasks with the configured architect and code with the configured developer.
argument-hint: "<feature-id> <feature request>"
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

Run the installed engineering pipeline from the target Git checkout using Bash. The current chat collects the request and displays results. The launcher creates the architect and implementation sessions with their configured models.

Derive a short lowercase, hyphenated feature ID from the request when none was supplied. Shell-quote the ID, request and any option values as literal arguments. Invoke `"$HOME/.local/bin/engineering-pipeline" start-development FEATURE "request"`. A user-supplied base branch can be passed with `--base REF`. To resume, pass only the feature ID. To answer a prior planning question, add `--note "answer"`.

For every launch, including a plain-text reply that requests edits or approves a phase, keep this chat with the worker until it reaches a checkpoint. Finish any checkout preparation in a separate Bash call. Launch once with Bash (`run_in_background: true`) and a description naming the feature. Take the exact output path from that launch's Bash result. Immediately run `"$HOME/.local/bin/engineering-pipeline" claude-progress ${CLAUDE_SESSION_ID} 'BASH_OUTPUT_PATH'` in a separate foreground Bash call, substituting the shell-quoted literal path. This attaches the new task even after a previous phase ended. If the launcher ran in the foreground, use its result directly.

While the watcher reports `Pipeline progress · running`, repeat the short foreground check. In ordinary chat messages, tell the user when a phase starts, what the worker is checking or changing, and any issue it reports. Skip duplicate heartbeats. If a check loses its attachment, repeat it with the exact output path from this launch and keep following the existing worker. At `Pipeline progress · ended`, read the result and bring the blocker, approval question or final result back to the user here. A background-task notification by itself is insufficient to end the turn.

At `await-plan`, read and summarize the requirements, acceptance criteria, design and implementation contract. Identify the code the plan will reuse or extend. For changes involving result lists or UI, name the planned backend queries and shared components where applicable, and surface any gaps. Link the files and ask the user to approve the plan or request changes. Only a reply explicitly approving that plan authorizes `start-development FEATURE --approve-plan`. The next checkpoint is `await-tasks`. Read `tasks.md`, show the numbered tasks, and ask for a separate approval. Only a subsequent reply explicitly approving that task list authorizes `start-development FEATURE --approve-tasks`. Use `--note "requested changes"` to produce a revised draft for fresh approval. A request to start, resume, or implement a feature is never approval of a plan or task list the user has yet to review.

At `needs-human`, tell the user which stage stopped and ask only for the specific missing evidence, clarification or decision from the saved checkpoint. Findings reported alongside a blocker are informational. Keep repair choices out of this checkpoint.

Only at `await-dev-fixes`, show the verification findings and their IDs, evidence, and impact. Ask which findings to address. After approval, invoke `start-development FEATURE --approve-fixes --finding ID`, repeating `--finding` for each approved ID. Use `--approve-fixes` alone only when the user expressly approves every finding. Treat new or remaining findings as a fresh approval checkpoint.

Surface the actual blocker or the verification result and artifact directory. At `await-ui`, hand product and UI validation back to the user. All planning, code changes and verification belong to the launcher.

If asked which models ran, execute `"$HOME/.local/bin/engineering-pipeline" models FEATURE` and report the provider observations for that feature.

Include the path to `.specs/features/FEATURE/model-audit.md` when reporting the outcome.
