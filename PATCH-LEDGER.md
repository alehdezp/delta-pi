# Patch Ledger (`alehdezp/delta-pi`)

- **Upstream repository:** `https://github.com/thehumanworks/delta-pi.git` (`@nothumanwork/pi-delta`)
- **Upstream base commit:** `c0b0e872` (`Move CI to checkout and setup-node v7 and pin Ubuntu 26.04`)
- **License:** `AGPL-3.0-only` (preserved verbatim in `LICENSE`; intentionally quarantined in a dedicated repository separate from MIT-licensed `alehdezp/jeito`).

## Active Fork Patches

| # | Area | Files | Purpose & Upstream Status |
|---|---|---|---|
| 1 | **`git-delta` CLI disambiguation & contract v11 probe** | `src/cli/cli.ts`, `src/cli/thread-commands.ts`, `src/cli/delta-cli.ts` | Prevents confusing Homebrew `git-delta` (`delta` pager) with the DeltaDB CLI binary; bumps `EXTENSION_CONTRACT_MAX` to `11` and adds `threadCapture` (`thread capture start\|stop`). Candidate for upstream PR. |
| 2 | **Tool edit-capture attribution (`codemode` / `edit` / `write` / `bash`)** | `src/recording/edit-capture.ts`, `src/recording/delivery.ts`, `index.ts` | Attributes checkout file mutations from `edit`, `write`, `codemode`, `bash`, `multiedit`, and `notebookedit` to their `toolCallId` via contract v11 without calling `pi.setActiveTools(...)` mid-session (preserving provider KV prefix cache stability under `tooltap`). Candidate for upstream PR. |
| 3 | **ACP tag stripping, secret redaction & tracked-secret refusal** | `src/recording/redact.ts`, `src/recording/title.ts`, `src/recording/content.ts`, `src/sharing/share.ts` | Strips `<acp ...>mNNNNN</acp>` wrappers injected by `billion-context`, omits context-compression meta-tools, redacts private keys/tokens/URL credentials/secret env values before outbox write, refuses `/delta-share` when Git tracks gitignored secret files (`.env*`, `*.pem`, `*.key`, `*credentials*.json`, `auth.json`), and extracts multi-file `[path#HASH]` headers from `jeito` `edit` tool payloads. Candidate for upstream PR. |
| 4 | **Compaction-safe entry tracking & multiplayer env sync** | `src/core/session-state.ts`, `src/watch/presence.ts`, `src/watch/watch.ts`, `src/setup/activation.ts`, `index.ts` | Tracks `recordedEntryIds` using `getBranch()` so compaction/resume never stalls or re-emits messages; syncs `DELTA_CURRENT_THREAD_ID` and `JEITO_STRICT_EXTERNAL_HASH=1` while remote collaborators or mounted worktrees are active; adds `DELTA_PI_DISABLE=1` and bounded headless timeouts (`HEADLESS_ORG_CHECK_TIMEOUT_MS = 3_000`) so non-interactive `pi -p` / subagents never stall on shutdown. |
| 5 | **Herdr `active-parents/` subagent bridge** | `src/subagents/subagents.ts`, `src/core/files.ts` | Writes private (`0600`) live-parent bridge records under `<dataDir>/active-parents/` keyed by canonical `cwd` and shared `git` common-dir so Herdr daemon subagent panes (`PI_SUBAGENT_ID` / `PI_SUBAGENT_NAME`, where `DELTA_PI_PARENT` is dropped by the daemon) still attach to their parent Delta thread. |
| 6 | **Regression test suite** | `test/jeito-upgrades.test.ts` (+ updated contract/behaviour/CLI tests) | Full unit & integration coverage for `[path#HASH]` diffs, `edit-capture`, `redactUpdate`/`stripAcpTags`, `trackedIgnoredSecrets`, `git-delta` guard, compaction-safe `recordedEntryIds`, multiplayer env sync, and Herdr `active-parents/` bridging. |

## Rebase Workflow

```bash
git fetch upstream
git rebase upstream/main
npm run check && npm run test:unit && npm run test:behaviour
```
