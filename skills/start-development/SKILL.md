---
name: start-development
description: Start or resume a feature in the pinned TLC development pipeline. Use when the user invokes /start-development.
argument-hint: "<feature-id> <feature request>"
disable-model-invocation: true
---

Run the installed engineering pipeline from the target Git checkout using Bash. The current chat collects the request and displays results. The launcher creates the architect and implementation sessions with their configured models.

Derive a short lowercase, hyphenated feature ID from the request when none was supplied. Shell-quote the ID, request and any option values as literal arguments. Invoke `"$HOME/.local/bin/engineering-pipeline" start-development FEATURE "request"`. A user-supplied base branch can be passed with `--base REF`. To resume, pass only the feature ID. To answer a prior planning question, add `--note "answer"`.

Wait for the process to exit. For a backgrounded Bash task, poll its output. Surface the actual blocker or the verification result and artifact directory. At await-ui, hand product and UI validation back to the user. All planning, code changes and verification belong to the launcher.

If asked which models ran, execute `"$HOME/.local/bin/engineering-pipeline" models FEATURE` and report the provider observations for that feature.

Include the path to `.specs/features/FEATURE/model-audit.md` when reporting the outcome.
