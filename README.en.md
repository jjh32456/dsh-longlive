# @jjh32456/longlive (Longlive)

A DeepSeek Harness plugin that keeps a long session healthy: **inspect it, back it up, and shrink it safely** before the context window fills up. No standalone UI; no network requests or telemetry in the default configuration (Router / RouterFace / embedding call the provider you configure, only after you enable them).
## What you get

- **27 tools** (plus **7** panel `router_*` tools, 34 total) for session health/backup/compaction/truncation, on-demand original-text fetch, memory cards, workers (fan-out is on by default since 1.8.0; set `workers.enabled: false` to disable), and the live-session registry.
- A memory store at `<DSH home>/longlive-memory` (on Windows: `%USERPROFILE%\.dsh\longlive-memory`), created on first start.
- Optional: the separate read-only panel `@jjh32456/dsh-longlive-panel@2.1.0` adds a sidebar named **潜望镜 (Periscope)**. The plugin itself ships no UI.
- **On by default since 1.8.0** (write side + real-time injection; added in 1.6.8): `sharedBrain.activity` writes activity rows from events (throttled to one row per key per 10 s, plus a conclusion row per turn/end) to `.longlive/board/activity.jsonl` and injects only unseen rows from other sessions (max 5 rows / 300 chars, zero tokens when nothing is new). It is independent of `presenceBus`; opt out with `sharedBrain.activity.enabled: false` and restart. All data stays in the local memoryRoot and is never uploaded.
- **On by default since 1.8.0** (set `false` to disable): `d2.enabled` trims oversized tool output (the full text is archived), `d6.enabled` freezes a per-task tool allowlist and registers `tool_search`. See [docs/FEATURES.md](docs/FEATURES.md) and [docs/CONFIG.md](docs/CONFIG.md) for enabling, budget and rollback.

## 2.3.1: memory / recall / forget fixes (released 2026-12-05, placeholder)

> Scope: this is a **fix release**. The **recall layer** (text-similarity dedupe removed — dedupe is distillation and now belongs to the forgetting layer; cumulative-hit weighting; the in-session criterion changed to “is that excerpt still in this turn’s context”) and the **hot-truncation** one optional switch (`cutAllHistory`) ship with 2.3.2. The **gate layer** (word-list merge / single-point receipt issuance / `unknown-turn` tightening for high-risk actions) is **still in progress and NOT part of this release** (see the 2.3.2 section “门（进行中）” in `CHANGELOG.md`). No configuration keys are added beyond that switch; the read-only panel stays `@jjh32456/dsh-longlive-panel@2.1.0` (peer `^2.0.0` unchanged). Measured counts, the per-fix list and acceptance evidence are **TBD** until the 2.3.2 pack/run is recorded — to be filled into the 2.3.2 section of `CHANGELOG.md` and §H of the shipped `docs/CLAIMS-EVIDENCE.md` (shipped with the package; §H still covers only 2.3.1 and the 2.3.2 part is a TBD placeholder). Do not cite TBD items as accepted results.

## 2.3.0: concurrency safety and memory loop (released 2026-12-05)

Measured on the shipped tree (commands and raw output in the shipped `docs/CLAIMS-EVIDENCE.md`（随包）), not predicted: still **27** longlive tools + **7** panel `router_*` = **34**; `node test/run.mjs` → **401 passed / 0 failed / 4 skipped**, `node test/run-rc.mjs` → **1716 passed / 0 failed / 35 skipped** (skips float with the host; the gate is failed=0).

- **Concurrency safety**: the state read-modify-write runs under a cross-process lease (`<memoryRoot>/.longlive/memory-state.lock`, bounded 5 s retry); the patch merges against the state read inside the lease, and a failed write rolls back only this process's entries instead of restoring a whole-file backup over other writers. Backups go through a retention policy (30 days / <=2 GiB, sha256 dedupe, UTF-8 manifest, root-file snapshots in `.longlive/backup-meta/`); new `scripts/restore-drill.mjs` restores the latest backup per base into a temp root read-only and verifies manifest / sha256 / state / cards / privacy (real-root drill PASS: 17,116 backups / state 523 entries / 144 cards / 0 privacy leaks). state WAL crash-recovery is **off by default** (`crashRecovery:true` opts in) and the default path creates no `.longlive/index`.
- **Memory loop**: a task-state workframe (`.longlive/workframe/current.json`: doing / waiting for / next) is injected at the first step of a new process or session only (no rehydration across mid-session compaction — known boundary); card writes/merges auto-scan for conflicts (candidates in `.longlive/conflicts/candidates.jsonl`, same-transaction `conflict_with` + `superseded_by`, idempotent daily B6 slot); decay/forget policies are configurable raw-passthrough blocks that emit daily `forget-decay-pending-<day>.md` proposals — the automated chain can never execute a tombstone (fail-closed `E_FORGET_SCHEDULER_EXECUTED`), confirmation stays `memory_forget confirm:"FORGET"`. autoProcedure evidence was collected but the feature stays **off by default**.
- **Action gate + feedback**: the gate uses a 90 s receipt window, matches only command-initial verbs, binds receipts to kind+session, and its refusal text gives the release path (call `memory_recall("<keyword>")` first). `memory_feedback` status/up/down/rollback are implemented (ledger `.longlive/hardgate/feedback.jsonl`, <=2000 rows / 180 days / <=2 per round); recall rows mark `used` and ranking picks the feedback up next round.
- **Index + evaluation**: INDEX writes are idempotent (content unchanged → `applied:true` + `status:'unchanged'`, no write, no backup, bookkeeping still advances); new `scripts/rebuild-index.mjs` performs a manual full rebuild (dry-run by default). Card query P50 0.270 ms, event query P50 5.059 ms. Golden set (30 cases, repo-only): hit@1 93.33% / hit@3 100% / MRR 0.9667, privacy leaks 0; cost A/B (B = plain-text BM25 baseline, B+C = current memoryRecall config): hit@1 88%→92%, MRR 0.92→0.94, ~3505→3651 tok_est per query, median latency 11.24→87.85 ms.
- **Experience**: panel read-only route **#28 `/api/longlive/workframe`** (field-level scrub, `E_WORKFRAME_ABSENT`, stale after 24 h); persona cap aligned to 120 chars; measured injection budget (normal turn P50=76 / P95=400 chars, card turn P50=400 / P95=990, zero over-limit).
- **Engineering**: `scripts/install-230.mjs` (install/uninstall/rollback/drill driver; version read from the target profile or tgz, auto-rollback on failure, fail-closed) and `scripts/watchdog-230.mjs` (generation health + restart receipts; port discovered from the generation state file, a stale generation never counts as healthy).
- **Known limitations**: autoProcedure off by default; no workframe rehydration across mid-session compaction; state WAL off by default; B2 forget-pending report still renders tags (3/56 in a copy); conflict `supersededBy` for procedure cards and `merge.mjs` direct writes remain open; INDEX daily refresh P50 57 ms (bookkeeping rewrite of a 386 KB state file, not the query path). Full list in [CHANGELOG.md](CHANGELOG.md) 2.3.0.

## 2.0.0: hard gates and memory governance (released 2026-11-29)

Measured on the shipped 2.0.0 tree (commands and raw output in the shipped `docs/CLAIMS-EVIDENCE.md`（随包）): **27** longlive tools + **7** panel `router_*` tools = **34**; npm payload = **330** files (`build-info.json fileCount`); 10 breaking changes (CHANGELOG 2.0.0 section), 32 changed files = 28 existing + 4 extensions, 16 new code files, 22 file-level changes (16 code + 6 docs), 48 actions, 4 waves.

- **Hard-gate audit trail**: `.longlive/hardgate/` holds `gate-log.jsonl` (hash-chained + head), `land-log.jsonl`, `last-run.json`, `conflict-candidates.jsonl`, `procedure-candidates.jsonl`, `forget-suggestions.jsonl`, `auto-authz.jsonl`; gate decisions are the closed enum `ok / zero-hit / disabled / fail / warn / skip`.
- **Daily memory health (D21)**: `src/memory/memory-health.mjs` is the only producer of `<memoryRoot>/.longlive/hardgate/health-YYYY-MM-DD.json` (schema `hardgate-health/v1`, nine count groups + sources + errorCodes). Same-day recompute overwrites atomically, each file is <=64 KiB, the last 90 daily files are kept, symlinks are refused, bad JSON is never zeroed; failures only write `errorCodes` and stderr. **Wired (D21)**: `registerFeatures` registers one daily job when memoryV2 is on and a memoryRoot exists — one lightweight post-startup run, then one run per local midnight; same-day reruns are skipped and `ctx.effect` releases the timer. Failures only write `errorCodes` + stderr, never a gate event.

- **New config blocks** (profile and package template): `recall` (links, archiveFailOpen), `identityCard` (maxChars 2233 / recentBudgetChars 1161 / handoffSummary), `hardgate.catchup` (4 keys), `hardgate.conflicts` (7 keys). `archiveRoot`/`archiveStatePath` are machine paths and are not written into the template. A host restart is required; rollback is documented in `docs/ROLLBACK-MATRIX.md`（仓库文档，不随包）.

## Install (3 commands)

```powershell
$DSH  = '<DSH install>\resources\runtime\cli\bin\dsh.cmd'
$NODE = '<DSH install>\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
& $DSH plugin --profile desktop add "file:<path>/jjh32456-longlive-2.5.0.tgz"
& $DSH plugin --profile desktop list --depth 0
& $NODE "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@jjh32456\longlive\scripts\longlive-doctor.mjs" --profile desktop
```

The commands above call `& $DSH` directly (the `dsh.cmd` path set above); if `dsh` is already on PATH you can drop the `& $DSH` prefix.

Fully quit and restart the host afterwards. Install from the local tgz with `plugin add`; do not use `npm install`.

## First run

1. Watch it: `autoTruncate` is on by default since 1.8.0; set `mode: "log"` and watch `<memoryRoot>/.longlive/logs/auto-truncate.log`; entries appear only after the threshold (default 300000) is exceeded.
2. Switch to `mode: "dryrun"` with `tokensThreshold: 5000`, `minTurns: 2`, and watch one planned cut (`"action":"dryrun-planned"`).
3. Switch to `mode: "request"`, wait for `auto-truncate.request.json`, then run `scripts/auto-truncate-run.ps1` **only when you are not using the app** (it closes and reopens the host).
4. Restore production values: `tokensThreshold: 300000`, `minTurns: 12`, `cooldownMinutes: 60`, `keepTurns: 12`, `keepTokens: 80000`.

## Read next

- [QUICKSTART.md](docs/QUICKSTART.md) — install to first truncation, with rollback.
- [CONCEPTS.md](docs/CONCEPTS.md) — tokens, compaction, two kinds of truncation, L1–L6, `on` mode.
- [FAQ.md](docs/FAQ.md) — 401/404, power loss, uninstall, moving machines.
- [README.md](README.md) — full Chinese introduction.

## Privacy & identity (1.8.0)

- Built-in identity is **neutral by default** in 1.8.0: no personal names or roles ship in the release. Define your own identity in `<memoryRoot>/IDENTITY.md`; when absent, a neutral default is used. Distillation's `who` defaults to empty and is injected only from your configuration.
- Shared-brain activity is **on by default since 1.8.0**: it writes and injects only inside your local memoryRoot and uploads nothing; opt out with `sharedBrain.activity.enabled: false` and restart.
- Shared-brain thinking is **on by default since 1.8.0, summary-level**: it injects summaries from other sessions only (no raw text, no logs), and reuses the privacy gate (`local_only` content is never written or injected); set `sharedBrain.thinkingInjection.enabled: false` to disable.
- The release package carries no memory store, session logs or machine paths.
- Details: [docs/PRIVACY.md](docs/PRIVACY.md).

## Boundaries

- **Procedure candidates (1.8.6, off by default)**: with `autoProcedure.enabled: true`, a completed turn is distilled by local rules into a four-section **candidate** under `.longlive/staging/auto-cards/procedures/` only. Candidates are never memory cards and are never recalled; promotion stays a manual `memory_procedure save` by the operator. Zero LLM and zero network by default; disabled means zero hooks, zero reads, zero timers. See the `autoProcedure` section of [docs/FEATURES.md](docs/FEATURES.md).
- It never rewrites memory prose or deletes sessions/cards. `memory_reinforce` updates frontmatter counters and appends a use note; prose is byte-verified unchanged. `memory_forget` archives by default.
- Backup, both truncations, and forget default to `dryRun` and need their confirm word; `session_compact` is controlled by `dryRun` only. Auto-truncation, router features and other plugin features default to on in 1.8.0 (explicit `false` disables); the confidence gate (`answerGuard.gate`) and a few safety/gray switches default to off.
- `request` mode (close/cut/verify/restart) is Windows-only; on Linux/macOS use `log` or `dryrun`.
- **Portability**: node is resolved through `process.execPath`, no absolute machine paths are baked in, and a clean `DSH_HOME` can install and run the package (Gate-4).
- **Quality gate**: Gate-3 uses the human-mechanism-calibrated criteria `GATE3-CRITERIA-V2` (v2.1, sha256 `40A2C62D2CD07DA1D36C6B9211427A9496A0BD525F4E0862ED21AE94BA318D6D`, (criteria file archived with release evidence, not shipped)); the old criteria remain as a dual-caliber comparison.
