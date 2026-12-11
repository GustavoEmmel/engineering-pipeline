# Engineering Pipeline

Run feature development and independent quality review from Claude Code. The pipeline starts a fresh provider session for each stage and records its evidence in the feature directory.

| Stage | Skill | Default model | Effort |
| --- | --- | --- | --- |
| Specify, design and create tasks | TLC Spec-Driven | Claude Fable 5.2 | xhigh |
| Implement each planned batch | TLC Spec-Driven | Claude Opus 5.5 | xhigh |
| Independently verify the implementation | TLC Spec-Driven | Claude Fable 5.2 | xhigh |
| Review behavior and UX, then recheck repairs | Branch Breaker | GPT-6.2 Astra | xhigh |
| Fix verified findings using the original contract | TLC Spec-Driven | Claude Opus 5.5 | xhigh |
| Review the final diff in a fresh session | The Judge | GPT-6.2 Astra | xhigh |

## Install on a Mac

Use a permanent location for the clone. The installer links Claude Code’s development commands, quality gate and command-line launcher to this clone. If a standalone Claude Code copy of `tlc-spec-driven` already exists, the installer saves it under `~/.claude/engineering-pipeline-backups/` (under `CLAUDE_CONFIG_DIR` for a custom profile) and prints its location.

```sh
gh repo clone GustavoEmmel/engineering-pipeline
cd engineering-pipeline
./install.sh
```

Git and Python 3 are required. Node.js 22+ and npm are used to install the locked TypeScript, LangGraph.js, Claude Code and Codex dependencies. If Node is missing or older, the installer can use Homebrew to install Node 22. With no Homebrew, install Node 22+ first. GitHub access is required for this private repository. The installer can be rerun from the same checkout.

### Provider accounts

```sh
~/.local/bin/engineering-pipeline login claude
~/.local/bin/engineering-pipeline login codex
~/.local/bin/engineering-pipeline doctor --live
```

Claude login opens the official subscription sign-in and saves the pipeline's separate CLI profile under `~/.config/engineering-pipeline/claude`. This lets Max subscribers select their subscription even when the system CLI uses Console API billing. Until that profile exists, the worker uses the current CLI credentials. Codex uses its local ChatGPT sign-in. The portable repository contains only configuration and code. Each machine needs its own provider sign-in. The optional live check sends a small request to each pin and consumes provider usage. Plain `doctor` checks installation, identities and pins offline.

## Use from Claude Code

Open a fresh local Claude Code session in the target Git checkout. Both `/tlc-spec-driven` and `/start-development` launch the same workflow and read their model pins from `pipeline.yaml`. Start with a feature description and a short ID.

```text
/tlc-spec-driven customer-search Search all customer records, including unloaded pages.
```

Both commands include the [standing development rules](development-rules.md) in every planning, implementation, repair and review session. The plan identifies code to reuse or extend, backend queries for search, filtering and pagination, and shared UI components for application markup. Reviewers check the changed code against the same rules.

The launching chat follows each worker through its checkpoint, including workers started by a plain-text approval or revision request. Claude reports progress during the run and brings the next decision back to that chat. Each worker registers its session and Bash output file when it starts, including on retries. The foreground progress check follows that file through completion.

Fable drafts the requirements, acceptance criteria, design, implementation contract and ordered tasks. Claude Code presents the plan for your approval, followed by a separate approval of the task list. Give feedback in the same chat to request a revised draft. Opus begins implementation after both approvals. During implementation it can tick checklist items for the current batch. The runner requires completion evidence to advance and checks the approved task wording after every batch. Fable independently checks the result and pauses for your decision if it proposes fixes. Once verification passes, validate the product and UI yourself.

```text
/quality-gate customer-search I checked and approve the UI. An empty search should show all records.
```

LangGraph’s context-preparation node reads the accepted artifacts and passes a stage-specific handoff to the next worker. Astra receives the accepted scope and a read-only view of the checkout. When Fable’s plan identifies material UX, accessibility, data integrity, performance or resilience risks, Branch Breaker starts separate pinned Astra sessions for those reviews. At `needs-human`, Claude names the blocked stage and asks for the missing evidence or decision, even when the review also lists findings. In the first reply at `await-fixes`, Claude shows the current repair proposal, asks which findings to fix, and waits for your selection. You can approve all, select a subset or leave repairs pending. Opus receives only the approved findings and the original implementation contract. A fresh Astra session checks the repairs and any outstanding findings, even when the fixer reports a blocked result after editing a partial set. The Judge reviews the resulting diff before you receive the final report. The default budget is three quality repair rounds. Unresolved disputes, unavailable essential coverage and exhausted repair budgets pause for a human decision. The local workflow ends with your final approval.

The slash commands use skill hooks to show new stage changes, worker commentary and tool activity in the active Claude Code chat while the workers run. The chat follows the current task until the pipeline stops for input or exits. Sessions with hooks disabled can still read the Bash task log. To watch the raw stream directly in the Claude Code terminal, prefix a CLI command below with `!` to run it in Claude Code's shell mode.

### CLI equivalents

```sh
pipeline="$HOME/.local/bin/engineering-pipeline"
"$pipeline" start-development customer-search "Search all customer records" --base origin/main
"$pipeline" status customer-search
"$pipeline" start-development customer-search --note "Include archived records"
"$pipeline" start-development customer-search --approve-plan
"$pipeline" start-development customer-search --approve-tasks
"$pipeline" quality-gate customer-search --approve-ui --note "Empty query shows all records"
"$pipeline" quality-gate customer-search --approve-fixes --finding QA1
"$pipeline" quality-gate customer-search --approve-final
```

Use `--note` during development for clarification or to revise a draft before implementation. During a repair checkpoint, repeat `--finding` for each approved ID, or use `--approve-fixes` by itself to approve the full set. The same repair flags work with `start-development` for findings from development verification. After a change to the reviewed checkout, run verification again with a development note or renew UI approval to restart the quality review. Use `--approve-final` after reading the reports. The default comparison base is the merge base with the remote default branch, or the starting HEAD in a local-only repository. Supply `--base` when targeting another branch.

### Reports and recovery

To retry an interrupted regression, run `quality-gate FEATURE` through the launcher in the same Claude chat. To supply observations collected outside the review sandbox, save them in `.specs/features/FEATURE/quality-gate/regression-evidence-<digest>.md` first. Use the repaired checkout's `digest` from `git rev-parse --git-path engineering-pipeline/FEATURE.json` (this command prints the checkpoint file's path). Record what you ran and observed. Only the matching revision's file is included in the regression.

Material gaps pause the gate at `needs-human`. With coverage complete, evidenced findings go to repair selection. If the reviewer's status conflicts with its evidence, the runner saves the original and effective status in `quality-gate/reconciled-*.json`. An unusable verdict, such as a duplicate ID or a pass with empty evidence, leaves the stage ready to retry and saves the original verdict and reason in `quality-gate/rejected-*.json`.

Feature files live under `.specs/features/<id>/`. The folder includes `implementation-contract.md`, `acceptance-criteria.md`, `proofs.md`, `human-approval.json` and numbered reports under `quality-gate/`. Reports record the exact model ID, effort and upstream skill revision. The Judge operates locally on the checkout before publication. Security review covers defensive source checks. Each Codex reviewer gets a disposable writable workspace for tests, with the project available for reading. Material checks that its local environment cannot run must be recorded as gaps.

Checkpoints live in the checkout's Git administrative directory under `engineering-pipeline/`. Resume a provider interruption by invoking the same phase and feature ID. Completed stages are skipped. A partially executed development task inspects the existing files before continuing. A change to the reviewed code, accepted spec or criteria requires renewed UI approval and a fresh quality pass. Git-ignored files and files outside the checkout are outside the approval fingerprint. Preserve the original implementation contract for the lifetime of the feature. Use a new feature for a replacement contract. Nothing in the pipeline pushes, posts reviews or merges automatically.

## Verify models used in a feature

Open `.specs/features/<id>/model-audit.md` for the per-session table. The runner updates it on each provider event and links each row to its original evidence. To display the same audit in a terminal, run this in the feature's checkout:

```sh
~/.local/bin/engineering-pipeline models customer-search
```

Each row shows a stage, the requested and provider-reported model, effort, session ID and outcome. The underlying JSON files are in `.specs/features/<id>/quality-gate/models/`. They record provider observations separately from the requested configuration. For Claude, a verified row requires the configured ID in the returned per-model usage breakdown. The raw record includes its token counts. Claude’s CLI does not echo an authoritative effective effort, so the table labels that value as requested. Codex reports both the selected model and reasoning effort in the thread handshake. Its record also includes the completed turn ID. Failed, interrupted and rerouted attempts remain visible. These are local diagnostic records rather than cryptographically signed attestations.

The audit also lists input, output and total tokens, elapsed time, estimated USD for every invocation, and total and mean cost per stage within the feature. Stage totals include completed and failed attempts. Each mean uses only attempts with a reported or estimable price, and the table shows that denominator. Claude costs come from the CLI's per-model usage. Codex costs use request-level token updates, separating ordinary input, cache reads, cache writes and output. The estimate uses Standard rates and assumes 30-minute cache retention. Long-context multipliers apply per request. Reasoning tokens are already included in output. Model prices and their source dates are in `pricing.json`. Add a rate there when swapping to a different reviewer if you want its cost estimated. Missing data appears as a dash. These estimates help compare workflow costs under API pricing. Your subscriptions have their own billing terms. [OpenAI model pricing](https://developers.openai.com/api/docs/models/gpt-6.2-astra) and [cache accounting](https://developers.openai.com/api/docs/guides/prompt-caching).

## Change a model

Edit `pipeline.yaml` in this clone. Each of the three role entries takes a full provider model ID and effort. The next invocation reads the file, including when resuming a checkpoint. A running invocation keeps its initial settings. Run `~/.local/bin/engineering-pipeline doctor --live` to validate your choices. Commit and push the file if other machines should install the new defaults.

Claude receives its model and effort explicitly, with a role-specific model allowlist and fallback disabled. Its result must report usage of the configured model. Codex checks the model catalog, requests the exact model and effort, disables provider model substitution and checks the resolved thread before sending the assignment. A reroute or provider error stops the stage. Provider IDs identify the version exposed by the service. The pipeline owns delegation and disables built-in agent tools for its workers.

## Check and update skills

From this clone, run:

```sh
./update-skills.sh --check
./update-skills.sh
```

The check reports each installed tree and the latest upstream tree. Exit 0 means current, 10 means updates exist, and any other failure signals an error. The update stages complete skill bundles and replaces `skills.lock.json` only after all three are available. New features use the updated skills. Checkpointed features keep their original skill trees. Keep the cache under `.pipeline/` for active features. Reinstalling in a new clone restores the checked-in lock. Commit and push `skills.lock.json` to reproduce an update on another Mac. Use this updater for the pipeline-managed Claude Code command. The standalone Codex skill has its own installation.

TLC Spec-Driven and The Judge come from the [Tech Leads Club catalog](https://github.com/tech-leads-club/agent-skills). Branch Breaker comes from [GustavoEmmel/branch-breaker](https://github.com/GustavoEmmel/branch-breaker).

## Development checks

```sh
npm test
```

The test suite exercises model routing, context handoff, repair budgets, evidence checks, checkpoint recovery and revision-bound approvals using isolated local Git repositories.
