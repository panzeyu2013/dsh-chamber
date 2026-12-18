# Contributing to dsh-chamber

dsh-chamber is the local desktop connection manager for dsh: the control plane hosts the local dsh instance (web profile); remote connections compose `dsh|gateway` targets with `ssh|http` transports; the UI is the dsh official frontend, source-reused and self-built; the explicitly started Gateway is a separate authenticated-by-default server shape. This guide covers the contribution process, validation, and what a good pull request looks like.

> 中文版: [CONTRIBUTING.md](../CONTRIBUTING.md)

## Development Environment

Requirements, clone, vendor bootstrap, `pnpm install`, `bundle:dsh`, running, build/packaging, CI/releases and repo layout: development docs [docs/DEVELOPMENT.en-US.md](./DEVELOPMENT.en-US.md).

```bash
git clone <REPO-URL> --recurse-submodules
cd dsh-chamber
node scripts/dev/bootstrap/ensure-harness-vendor.mjs   # must run before pnpm install
pnpm install
pnpm run build:artifacts
pnpm run build:renderer
swift run --package-path macos DSHChamber  # debug the macOS desktop UI from source
pnpm run dev:desktop                      # debug the Windows Electron desktop UI from source
```

## Testing

The single source for the gate roster is `scripts/gates/registry/gate-surfaces.json` (gate ids, their modes, and local/CI/release surface membership); the root `package.json` is only the command entry point, not the roster — do not hand-maintain a `test:*` list:

```bash
node scripts/gates/runners/run-checks.mjs static --list     # static mode (static / policy gates)
node scripts/gates/runners/run-checks.mjs tests --list      # tests mode (same set as ci.yml)
node scripts/gates/runners/run-checks.mjs typecheck --list  # type-check mode
node scripts/gates/runners/run-checks.mjs full --list       # full = static + typecheck + tests
```

On macOS, `tests` and `full` include Swift Release XCTest, the Darwin directory-lock test, and renderer validation; on Windows, `tests` and `full` cover the win32 platform gates and Electron shell tests. The release workflow runs packaging tests, acceptance of the candidate app, and Windows NSIS installer / update feed verification. The gate registry lists standalone checks such as remote-state acceptance. `pnpm run smoke` prints `SKIP` when dsh is absent. [Release checklist](./checklists/release/release-checklist.md) · [Gate registry](../scripts/gates/registry/gate-surfaces.json)

## Before Submitting

| Stage | Entry point and coverage |
|---|---|
| Local development and commit | Run `pnpm --filter <pkg> run test` for a package or `pnpm run test:swift` for Swift. Add `check:static`, `check:typecheck`, or a focused reproduction as the change warrants. Follow [document validation](./AGENTS.md#5-文档变更流程) for prose. |
| Before pushing code | Finish `pnpm run check:full` on the final changes. Static checks, type checks, script unit tests, and package tests share a pool. macOS also runs Release XCTest, the Darwin directory-lock test, and renderer validation; Windows also runs the win32 platform gates and Electron shell tests. |
| Push / PR CI | Linux runs repository gates, package and type checks, and shared builds. One macOS job runs Release XCTest, the directory-lock test, and bridge contract checks; one Windows job runs `test-windows` (win32 contracts and Electron shell tests) and `test-windows-pack` (NSIS packaging rehearsal). The classifier selects file checks for prose-only changes. [CI workflow](../.github/workflows/ci.yml) |
| Release | Verify ordinary CI for the same SHA. Release and release dry runs run `pnpm run test:macos`, including a real DMG round trip, and assemble the app and the Windows NSIS installer, verifying bundled Node, sidecar startup, web assets, and the Windows `app-update.yml` / feeds. Formal releases verify macOS signing, notarization, and the Sparkle update feed; Windows stable and beta installers remain unsigned (restoring Authenticode signing requires an explicit workflow change, see [design 23](./design/desktop/23-windows-support.md) §6), and releases still verify the `latest.yml` / `beta.yml` update feeds. [Release checklist](./checklists/release/release-checklist.md) |

Use `--list` for a mode's coverage and `--jobs N` for its concurrency limit. When local full checks on macOS shard XCTest by class, they verify every discovered case executes once and return the native slots to the file pool when finished. With enough capacity, the baseline and transformed upstream type graphs each take one slot and run in parallel. The renderer may be reused when the build input digest and output fingerprints match. `--fresh` forces a rebuild, and CI always rebuilds it.

For a change in one test domain, run just the corresponding manifest group, for example `pnpm run test:renderer-shell --group session-state`. You can repeat `--group`. Focused runs retain the manifest's Node flags, timeouts, and test-case checks.

Daily gates, package test entry points, and XCTest allocate a fresh temporary directory on a memory-backed filesystem for each run. macOS uses a temporary APFS RAM disk and Linux uses `/dev/shm`. Test entry points report an error if RAM scratch cannot be created. On exit the supervisor stops the test processes before releasing the directory or volume. The release packaging suite uses the memory-backed scratch directory by default too; set `DSH_PACK_TEST_RAM=0` to fall back to disk.

Use `pnpm run check:full --profile` to save stage durations, concurrency changes, file start offsets, and case totals under `.tmp/check-profiles/`. For process wall time or timings from individual tools, use `DSH_TEST_TIMING=1 /usr/bin/time -p pnpm run check:full --profile`. Compare runs on the same machine with the same concurrency and build-cache state, and check the case counts. Measure release assembly and acceptance separately. Record final evidence and uncovered scenarios in the PR's Validation section.

## Code Style

- Erasable-only TypeScript (`"type": "module"`, zero build; sources run natively via Node type stripping, see `tsconfig.json`); contract validation is hand-written TS (zod-reuse deviation in the design docs).
- Follow the existing `src/` layout: single-purpose files with a top doc comment.
- Match error handling and naming to neighboring code.
- No unrelated refactors; keep diffs focused.

## Commit Messages

Commits follow [Conventional Commits](https://www.conventionalcommits.org/):

```
type(scope): subject
```

- type — one of: `feat` (new capability), `fix` (bug fix), `chore` (build/tooling), `docs`, `refactor`, `test`, `ci`, `perf`, `style` (formatting), `revert`.
- scope — optional; prefer the affected package or area: `control-plane`, `renderer`, `desktop`, `sidebar`, `settings-bridge`, `cli`, `ci`, `docs`, `packaging`.
- subject — imperative, no trailing period, ≤ 72 characters ("fix" not "fixed"; "add" not "adds").
- language (mandatory) — commit messages are always English: subject and body both (the examples below are canonical). The repository's Chinese history is not a precedent; every commit added from this rule onward is English, so upstream and outside contributors can search and cite it. Code comments, design docs and PR bodies may stay Chinese.
- body — when the change is not self-evident, explain the *what* and *why* after a blank line; reference the relevant design/progress doc or issue.
- breaking changes — append `!` after type/scope (e.g. `feat(desktop)!: ...`) or add a `BREAKING CHANGE:` footer, and describe migration impact in the body.

Examples:

```
feat(control-plane): add per-instance health endpoint
fix(desktop): await tunnel dispose before quit
ci(release): enforce channel-specific update assets
docs: document the commit message convention
```

One logical change per commit; split commits that bundle unrelated changes.

## Scope Discipline

- Anything the dsh host, its plugin ecosystem, or the reused dsh frontend already provides is attached or served, never re-implemented.
- Domains removed from scope (walkthrough, notification center/history, terminal rendering/input, web preview, MCP, thin-shell chat UI, control-plane session runtime, …) must not return in any form. Ratified bounded exceptions only:
  - Design 08's in-instance Git worktree plugin
  - Design 17's separately invoked gateway (shell + host duties + seed registry)
  - Design 18's shared dsh runtime-management core
  - Design 19's desktop native notification projection (Swift `UNUserNotificationCenter`; the Windows Electron notification edge is owned by design 23)
  - Design 20's trusted open-in edge capability (including its local-shape in-instance host domain `openInApp`, boundaries in design 20 §6.3)
  - Design 24's in-instance archive-cleanup host domain `archiveCleanup/{probe,purge}` (delete-only, whole-subtree skip while running, idempotent; narrowest boundaries in design 24 §2)
  - Design 28's right-sidebar browser client plugin (remote-browser: desktop dual-flavor native guest carriers — one child `WKWebView` per tab on macOS Swift and one child `WebContentsView` per tab on Windows Electron; the only intentional difference is the SSH reverse-proxied alias and its lease lifecycle; narrowest boundaries in design 28 §1/§4/§5).

  None may introduce an execution surface, session consumer, notification history, or fact authority into `packages/control-plane` or the renderer.
- For any new domain feature, ask first whether dsh native, the plugin ecosystem, or the host web frontend already covers it; if so, don't build.

## Pull Requests

Pull requests are review handoffs, not just diffs: a reviewer must understand intent, assess risk, and verify the result without redoing the contributor's work.

Before opening a pull request:

1. Read [`AGENTS.md`](../AGENTS.md), [`docs/INDEX.md`](./INDEX.md) (the repository docs map), and the relevant design/progress docs ([`docs/design/INDEX.md`](./design/INDEX.md) is the design entry; overview `docs/design/01-overview.md`).
2. Keep the change focused; separate unrelated cleanup or refactors.
3. Run the validation required by the change, not only the broad commands above.
4. Complete the pull request template with concrete, current evidence for the final PR HEAD.

### Pull Request Contract

Every pull request must explain:

- Intent: the user or maintainer problem being solved and the resulting behavior.
- Non-goals: nearby behavior intentionally left unchanged where scope could otherwise be ambiguous.
- Affected surfaces: packages, runtimes, persisted/external contracts, and user-visible states affected by the change.
- Repository guidance: the AGENTS.md rules and owning design/progress docs that applied, why, and how the implementation satisfies them.
- Validation: exact commands and manual checks performed, their result, and anything that was not verified. A command name without a result is not evidence.
- Risk and failure behavior: failure, rollback, cleanup, compatibility, security, performance, or cross-runtime considerations.

Do not claim runtime, auth, protocol, or platform correctness from static checks alone; if required validation could not be performed, say so and why.

## Not a Developer?

You can still help:

- Report bugs or UX issues — even "this felt confusing" is valuable feedback
- Test on different platforms and environments (local host, SSH, different OSes)
- Suggest features via issues
- Ask and answer questions in the issue tracker

## Questions?

Open an [issue](https://github.com/panzeyu2013/dsh-chamber/issues) or read the design docs in [`docs/design/`](./design).
