# Changelog

All notable changes to dsh-chamber are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Release artifacts and per-release notes also live on the GitHub Releases page
(`https://github.com/panzeyu2013/dsh-chamber/releases`).

> 中文版: [CHANGELOG.md](../CHANGELOG.md)

## [0.4.9-beta.3] - 2027-01-02

### Before upgrading

- **The Windows installer remains unsigned.** SmartScreen may flag the publisher as unknown; the macOS app remains signed and notarized.

### Fixed

- **The Delete entry for remote sessions in the archive manager and session and workspace menus could disappear.** Opening these surfaces now temporarily mounts a reclaimed remote source in the background and shows Delete once the source is ready; the archive manager shows a checking status while it waits. The temporary mount is released on close, while resident or user-opened sources stay mounted.

## [0.4.9-beta.2] - 2027-01-02

### Before upgrading

- **The Windows installer remains unsigned.** SmartScreen may flag the publisher as unknown; the macOS app remains signed and notarized.

### Fixed

- **The Delete entry in the archive manager and session menu no longer disappears in some local builds.** After session deletion support was integrated, development launches could reuse stale frontend build outputs and treat the host as unable to delete. Development launches and local checks now detect and rebuild stale artifacts, and release verification enforces artifact freshness. Mounted hosts on the new version show Delete again; older remote hosts still hide it based on capability.
- **Sessions being deleted no longer appear in sidebar search results.** Sidebar local search now uses the deleting-session set published by the host to hide sessions temporarily while they are being deleted, matching the list.
- **Gateway read-only session state no longer stays Running after a session is released.** Under the new session event semantics, released sessions are relisted with an unavailable summary, and gateway session state clears the running mark accordingly.
## [0.4.9-beta.1] - 2027-01-02

### Before upgrading

- **Bundled dsh updated to `0.4.1-alpha.2`.** This upgrade adds no new data migration steps. If you are upgrading directly from a version that uses dsh 0.3, stop the instance and back up the entire `DSH_HOME` directory and any external storage first; the first launch migrates workspace and scheduled task data, which older versions may not be able to read.
- **The Windows installer remains unsigned.** SmartScreen may flag the publisher as unknown; the macOS app remains signed and notarized.
- **The bundled model catalog has changed.** It removes 22 older chat model entries, lowers the capacity of 11 models and makes one OpenCode model text-only. If a default model, preset, saved model override or existing session references a removed model ID, replace it manually; DSH does not replace models automatically.
- **Older plugins may need an update.** dsh 0.4.1 includes several breaking plugin-facing changes; upgrading the app does not replace installed plugins. If a plugin fails to load or behaves unexpectedly, update it to a version compatible with dsh 0.4.1.
- **Custom presets need `@deepseek-ai/dsh-tool-cua` explicitly for computer use.** The built-in Agent, Legacy and `cua-mcp` presets include it; custom or previously saved presets must be updated manually, and Minimal mode no longer provides `cua_run_code` by default. If you customized `cordis` presets or tool permissions, back up your profile and external bundles first, then follow the upstream migration guide to review and restore tool restrictions.
- **Older remote dsh hosts do not offer session deletion.** Upgrade the remote instance before the delete entry appears. After upgrading Chamber, connecting to a remote instance removes the standard archive-cleanup loader row previously written to remote profiles; running remote processes need a configuration reload or restart to take effect.

### Added

- **Sessions can be permanently deleted.** The session row menu offers Delete after Archive or Restore, and both regular and archived sessions can be deleted, including the session you are viewing. Deletion is performed by the session's owning host, stops related work and removes subagent sessions, side conversations and bound scheduled tasks. It cannot be undone (regular forks, existing shares and other independent copies may remain). Deleting the current session exits it in the interface.
- **The archive manager supports batch deletion.** View archived content in the source header supports browsing by workspace, single, multiple and select-all selection, restore and delete. Results list each deleted or already absent, busy, failed and unknown item; one failed item does not block the others.
- **Windows installation-directory protection.** When the installed Windows app creates a workspace or adds a folder to one and the chosen folder is inside the app installation directory, it explains that the directory is replaced on app updates and asks for confirmation first. Canceling or selecting another folder issues no write.

### Changed

- **Session modes and presets have changed.** New sessions use Agent mode (`ptc`) by default; Standard mode is renamed Legacy mode and is off by default, Minimal mode is hidden, and the built-in Creator mode is removed. Existing Standard and Creator sessions and scheduled tasks continue in Legacy mode and keep their original log IDs. Using Chat mode or opening an imported DeepSeek conversation with no mode set turns Chat mode on unless you turned it off manually. Switching presets is rejected while a turn is running or a turn has started under the recorded preset.
- **Web search uses the DeepSeek Search API by default.** With no saved search provider choice, all model routes use it and are billed per successful search instead of as token-billed auxiliary model requests; select DeepSeek server-side search under Web search and fetch to switch back. Gateway deployments must serve `/v1/tools/search`.
- **Plain-text and source-file previews now use the code viewer.** It shows line numbers and supports find and copy; the built-in Plain text preview option is gone; if the viewer is missing or fails to load, the preview shows an error. Custom client plugin lists must enable both document preview and the code viewer.
- **The temporary draft box while a new session opens is gone.** Creating a session opens the target session directly, and you can type as soon as the editor binds without waiting for history; quick creation no longer flashes a box or steals focus.
- **The Windows title bar layout has changed.** The sidebar toggle stays at the top left; when the sidebar is collapsed, the New Session button stays in the title bar next to the toggle. Instances share one title bar menu.
- **Auto permission mode (optional plugin, off by default) now reviews each whole model reply.** If any call is denied, the whole reply does not run; a review failure asks the user once. When the plugin is not loaded, calls in Auto permission mode sessions are denied; removing the plugin at runtime switches those sessions to Workspace Write (or Full access when open persistent terminals prevent tightening the sandbox).

### Fixed

- **Composer readings stay stable during reconnects on slow networks.** Model, permission, usage and context controls keep their last confirmed display, so changes in the input bar height no longer shift bottom-pinned text; new values update when they arrive. While refreshing, model and permission pickers are disabled and close their menus, and pending permission choices affect only the connection that made the request.
- **MCP servers with instructions over the limit no longer fail to connect.** The server connects and registers its tools as usual; oversized instructions are truncated and a warning is logged.
- **Closing the window or shutting down on Windows is no longer silently blocked by the page.** The main window ignores page unload confirmations and exits through the app's own quit and update flows.

## [0.4.8] - 2026-12-27

### Before upgrading

- **Bundled dsh updated to `0.4.0-rc.1`.** The first launch migrates workspace and scheduled task data. Older versions may be unable to read it. If you might roll back, stop the instance and back up the entire `DSH_HOME` directory and any external storage before upgrading. Restoring the snapshot overwrites changes made after the backup.
- **The Windows installer is unsigned.** SmartScreen may flag the publisher as unknown. The macOS app remains signed and notarized.
- Update older plugins separately to MCP `0.4.0`, Memcurio `0.1.2` and Free Search `1.5.6-chamber.2`. Upgrading the app does not replace installed plugins.

### Added

- **The Windows 11 x64 desktop app is back.** Manage local and remote instances in one window, use system notifications, the tray and keyboard shortcuts, and open files in the current workspace. Live previews of computer use show windows from the local instance only.
- **Follow the virtual pointer in live previews.** On macOS and Windows, you can see where the agent moves the pointer, clicks and drags.
- Sign in to a separate DeepSeek account for each trusted remote instance. Confirm the host identity in the sidebar’s More menu. Authorization stays on that host.
- The More menu at the bottom of the sidebar groups settings, account controls and feedback. Opening Settings selects the current instance.
- **Search conversation text by source.** The sidebar highlights matches. Select More to see additional results. Each source has its own search and cancellation controls. If an older instance cannot search message text, the sidebar tells you what it can search.
- **Start a draft while a new session opens.** The draft moves into the corresponding session when the workspace opens. If the transfer fails, you can still copy the text.
- **Six more desktop languages.** Japanese, Spanish, French, German, Russian and Portuguese are now available alongside Chinese and English.

### Changed

- Computer use is on by default. If you switched it off, it stays off. A notice appears on first use. By default, unanswered app access requests are denied after 30 seconds. You can turn off Computer use under Built-in plugin settings in Plugins.
- **Chat mode uses only web search and fetch.** The default Chat preset also omits the usual working directory reminder. Start a new session in Standard mode to work with files or use other tools.

### Fixed

- Fixed a clipped installed plugins list in Settings → Plugins. The list and details now adjust to the height of the settings window and scroll independently.
- **Sending immediately after switching models on a slow connection** now waits for confirmation of the switch. If the switch is unconfirmed, the app holds the message and asks you to check the model. If delivery is uncertain, you can expand the message to review and copy the original text.
- **Switching sources or reconnecting** keeps searches on other sources running. Only the latest query runs when the connection returns. Switching sources also closes any pending archive confirmation from the previous source.
- **File previews and exports across hosts** now read from the host running the session. The preview pane explains when a PDF cannot be displayed or an Office document cannot be converted to PDF.
- **Shortcuts follow the visible source.** Background sessions no longer intercept keyboard actions. Moving the pointer into and out of a long session list also causes less stutter.
- Switching instances or sessions hides the previous session’s local previews. Automation continues in the background.
- A failed update check or download no longer puts a red dot on the Settings button in the sidebar. Error details remain available in Settings.

## [0.4.8-beta.4] - 2026-12-27

### Before upgrading

- If you are upgrading from a version that uses dsh 0.3, stop the instance and back up the entire `DSH_HOME` directory and any external storage first. Bundled dsh `0.4.0-rc.1` migrates workspace and scheduled task data on first launch. Older versions may be unable to read it.
- The Windows installer is unsigned. SmartScreen may flag the publisher as unknown. The macOS app remains signed and notarized.

### Fixed

- Fixed a clipped installed plugins list in Settings → Plugins. The list and details now adjust to the height of the settings window and scroll independently.

### Plugin compatibility

- If you use older plugins, update them separately to MCP `0.4.0`, Memcurio `0.1.1` and Free Search `1.5.6-chamber.1`. Upgrading Chamber does not automatically replace these plugins.

## [0.4.8-beta.3] - 2026-12-27

### Before upgrading

- **Bundled dsh updated to `0.4.0-rc.1`.** The first launch migrates workspace and scheduled task data. Older versions may be unable to read it. If you might roll back, stop the instance and back up the entire `DSH_HOME` directory and any external storage before upgrading. Restoring the snapshot overwrites changes made after the backup.
- **The Windows installer is unsigned.** SmartScreen may flag the publisher as unknown. The macOS app remains signed and notarized.

### Added

- **Search conversation text by source.** The sidebar highlights matches. Select More to see additional results. Each source has its own search and cancellation controls. If an older instance cannot search message text, the sidebar tells you what it can search.
- **Start a draft while a new session opens.** The draft moves into the corresponding session when the workspace opens. If the transfer fails, you can still copy the text.
- **Six more desktop languages.** Japanese, Spanish, French, German, Russian and Portuguese are now available alongside Chinese and English.

### Fixed

- **Sending immediately after switching models on a slow connection** now waits for confirmation of the switch. If the switch is unconfirmed, the app holds the message and asks you to check the model. If delivery is uncertain, you can expand the message to review and copy the original text.
- **Switching sources or reconnecting** keeps searches on other sources running. Only the latest query runs when the connection returns. Switching sources also closes any pending archive confirmation from the previous source.
- **File previews and exports across hosts** now read from the host running the session. The preview pane explains when a PDF cannot be displayed or an Office document cannot be converted to PDF.
- **Shortcuts follow the visible source.** Background sessions no longer intercept keyboard actions. Moving the pointer into and out of a long session list also causes less stutter.

## [0.4.8-beta.2] - 2026-12-18

### Added

- **Sign in to each remote instance with its own DeepSeek account.** Only while an SSH or HTTPS connection is available and its identity matches, More → Sign in in the sidebar shows the hostname, instance ID and transport for confirmation; the instance then starts its own official web sign-in and authorization stays on that host. Offline sources and plaintext HTTP keep only More → Settings. Leaving the current view or changing the source revokes pending requests. A signed-in account can view account details and sign out. Local sign-in is unchanged.
- **A unified sidebar More menu.** Settings, account, sign-in/sign-out and feedback entry points share one menu at the bottom of the sidebar; opening settings selects the current instance again. A signed-in account shows the current instance’s avatar and account name; collapsed, it shows only the icon or avatar. The update indicator appears beside the menu only when the sidebar is expanded.

### Changed

- **Bundled dsh updated to `0.3.0-rc.4`.** Bash calls can omit `description` at execution and replay time (the model tool schema still requires it); terminal cards recognise a one-shot command by an absolute `cwd` in the result and keep the generic result otherwise.
- **Windows installers remain unsigned.** Windows installers for both stable and beta channels ship without publisher signing, so SmartScreen may warn that the publisher is unknown. macOS builds remain signed and notarized.

## [0.4.8-beta.1] - 2026-12-17

### Added

- **The Windows 11 x64 desktop app is back.** Manage local and remote instances in one window, use system notifications, the tray and keyboard shortcuts, and open files in the current workspace. Live previews of computer use show windows from the local instance only. This beta’s Windows installer is unsigned. SmartScreen may flag the publisher as unknown. The macOS app remains signed and notarized.
- **Follow the virtual pointer in live previews.** On macOS and Windows, you can see where the agent moves the pointer, clicks and drags.

### Changed

- **Bundled dsh updated to `0.3.0-rc.3`.** Computer use is on by default. If you switched it off, it stays off. A notice appears on first use. By default, unanswered app access requests are denied after 30 seconds. You can turn off Computer use under Built-in plugin settings in Plugins.
- **Chat mode uses only web search and fetch.** The default Chat preset also omits the usual working directory reminder. Start a new session in Standard mode to work with files or use other tools.

### Fixed

- Switching instances or sessions hides the previous session’s local previews. Automation continues in the background.
- A failed update check or download no longer puts a red dot on the Settings button in the sidebar. Error details remain available in Settings.

## [0.4.7] - 2026-12-15

> **If you installed the original v0.4.7, reinstall it manually.** This build fixes the “3 required entries did not activate” error when opening an instance. The version number is unchanged, so the app will not offer this fix as an update. Quit Chamber, download the DMG again from this release, and replace the installed app.

### Added

- **Watch live previews of computer use.** After granting permission on your Mac, you can watch the app windows being automated by your local instance in floating panels. “Show live previews” is on by default in the Computer use plugin. Turning it off leaves automation running. Switching to a remote instance hides local previews.

### Changed

- **Bundled dsh updated to `0.3.0-rc.2`.** Open the current instance’s plugin details directly from a Computer use permission prompt or preview panel to review and configure the required system permissions.

### Fixed

- **Restart after a clean local shutdown.** Fixed a false warning that could block a restart even after the local instance had stopped normally. If Chamber cannot confirm that shutdown cleanup finished, it pauses the restart and tries to bring the local instance back online.

## [0.4.6] - 2026-12-13

### Added

- **Find text and reference sessions.** Press Cmd+F in a conversation to search loaded messages, reasoning and tool output. Drag a session from the sidebar into another composer on the same source to insert a reference. The session status panel can open subagent conversations in the right sidebar.
- **Return to sessions from the menu bar.** The menu lists recent items by source, with sessions waiting for input ahead of unread completions. Select one to bring back the main window and open that session.
- **Archive a workspace’s sessions and review code.** The workspace menu can archive all sessions in one action. If any session is running, the entire operation is cancelled. Enable Forge to review GitHub PRs and GitLab MRs from the sidebar. Each source keeps its own review drafts and read markers.
- **Work with remote files on your Mac.** Save session artifacts or drag them to Finder, preview Office files from local, SSH and gateway sources with Quick Look, or open SSH files with VS Code Remote-SSH. General settings now offer a code preview with search and copy.
- **Recovery and diagnostics.** When startup fails or the app encounters a serious error, the recovery dialog can offer a restart, Safe Mode, or a way to back up the local plugin configuration and disable third-party plugins. The Help menu locates the latest report on your Mac.

### Changed

- **Bundled dsh updated to `0.3.0-rc.1`.** You can import DeepSeek conversations into a selected source. Word, PowerPoint and Excel guidance now uses `/office`. Update any custom workflows that reference the old Office commands. Local instances and gateways check the minimum runtime version before starting.
- **Faster startup and switching.** The app starts the local service while creating the window and loads optional plugins later. Long conversations first show recent content and messages near your reading position, loading older history as you scroll up. When you switch servers, the current conversation stays visible until the next one is ready.
- **Local work checks before quitting and updating.** The default quit confirmation lists tasks, queued messages and scheduled reminders that could be interrupted. The app checks for updates automatically. You choose when to download and can defer installation while tasks are running.
- **Sidebar and browser controls.** Pin frequently used panels next to their source. After a menu closes or a drag ends, the preview delay restarts if the pointer remains over the row. The right sidebar browser supports local file uploads, and voice input can request microphone access.

### Fixed

- **Switching between sources.** Late replies from old connections no longer override the current selection. Plugin settings, directory selection, file previews and worktree actions stay with the initiating source. Different SSH sources can open services on the same port at the same time.
- **Recovery on unreliable connections and in the background.** Chamber retries stalled handshakes and fills gaps in session history after reconnecting. It reduces duplicate completion alerts, corrects unread badges in the background and preserves notification clicks and deep links across window reloads.
- **Drafts and history.** The worktree “+” button recovers unsent drafts. Archived-session cleanup preserves independent side conversations and sessions created by rewinding. Logs mask temporary credentials in links even when startup messages and diagnostics interleave.

## [0.4.6-beta.20] - 2026-12-12

### Changed

- **Spend less time waiting for local dsh to become ready.** The Mac app starts the local service while creating the window and can reuse compiled modules on subsequent launches. First launch sets the default language directly and preserves any existing language preference.
- **Reduce plugin startup work.** Each compatibility check reuses package manifests and startup skips a redundant reload when configuration is unchanged. MCP, plugin management and web conversion now load some dependencies on first use.

### Fixed

- **Keep the current selection when switching servers.** Late responses from a previous source no longer override the new selection while multiple sources load. Combining duplicate list refreshes reduces the wait when switching workspaces and sessions.

## [0.4.6-beta.19] - 2026-12-12

### Added

- **Reference another session from the same source.** Drag a session from the sidebar into another session’s composer to insert a reference. Switching sources or replacing a connection cancels a pending drop.
- **Optional code preview.** Enable the new file preview in General settings to read, search and copy code in the right sidebar with read-only CodeMirror. The option is off by default.

### Changed

- **Bundled dsh updated to `0.3.0-alpha.1`.** DeepSeek conversation imports use the selected source. Archived-session cleanup preserves the separate records of independent side conversations and sessions created by rewinding.
- **Less work when returning to the window.** When the window is obscured, visual refresh timers and animations pause. Redundant status updates are combined on return. Focus changes alone no longer reschedule message history loading. Confirming a drag reorder in a large workspace also takes less work.

### Fixed

- **Host log redaction.** Logs mask temporary credentials in launch links even when startup messages and diagnostics arrive interleaved.
- **Recovery on unreliable connections.** Chamber retries when a remote accepts a connection but stalls during the handshake. Cancelling a request no longer counts as a connection failure, and other sources can stay responsive.
- **State after recovery.** Pending operations from a previous background service can no longer overwrite the new window’s badge. When saving settings in quick succession, earlier replies preserve newer edits.
- **Locate downloaded files on your Mac.** After saving a remote file, revealing it opens the local folder where you saved it.

## [0.4.6-beta.18] - 2026-12-11

### Added

- **A macOS recovery dialog and diagnostic reports.** If the app fails to start or hits a serious error, the dialog can offer a restart, a restart in Safe Mode, or an option to back up the local Web profile's plugin settings and disable third-party plugins. Installed plugin packages are kept. Reports for app and local dsh failures are saved on the Mac. Use the Help menu to find the latest report in Finder.

### Changed

- **Quitting checks local work first.** The quit confirmation is on by default and identifies any running tasks, queued messages, or scheduled reminders that would be interrupted. When Chamber can't check, you can keep waiting or choose to force quit.
- **Installing an update protects local work.** The app still checks for updates automatically, and you choose when to download them. It checks local tasks before installing and lets you defer when work is in progress. If it finds a type of work you haven't confirmed, or if it can't verify a clean local shutdown, the app cancels installation and lets you retry.

### Fixed

- **Creating a workspace from the sidebar opens the directory browser again.** Directory selection, session search, and Git worktree removal stay with the source where you started the action. If that source disconnects or is replaced, stale requests can't reach the new source or interrupt your current session navigation.

## [0.4.6-beta.17] - 2026-12-10

### Changed

- **Sources share one session navigation list.** The sidebar reuses the list as you switch sources, and menus and panels follow the current source. Moving the sidebar preserves its scroll position and keyboard focus.
- **Background conversations release their transcript views as needed.** Each source keeps its plugins, composer, and session state available. When a standard chat goes offscreen, it releases its transcript view and restores the session and reading position when you return.
- **Startup prioritizes the main session view.** Optional plugins load after the main view mounts, reducing the work that competes with opening a source.

### Fixed

- **Collapsed process groups show only their summaries while scrolling through long sessions.** Expanding a group shows its items, and collapsing it releases them. Selecting across unrendered text keeps the transcript window bounded, and copying an incomplete selection prompts you to adjust it.
- **The local source reports ready once its runtime activates.** Session entry points wait for the runtime during startup and recovery.

## [0.4.6-beta.16] - 2026-12-09

### Added

- **Find in the loaded conversation.** Cmd+F opens a Find bar inside a session: typing scans the loaded transcript forward from the current match (assistant text and reasoning, user and context messages, tool names and output) and shows an excerpt; Enter / Shift+Enter or ↑ / ↓ move to the next / previous match, and Esc closes the bar and restores focus. Find never loads unread history: a match's window is mounted before it is located, and the bar closes when the page is not visible or the painted source changes.

### Changed

- **Long sessions mount only the reading window and the latest content.** Past 80 entries, the transcript keeps the 80 rows around the reading position plus the latest 12 rows, and the rest of the history becomes a scrollable placeholder; the window follows scrolling and the saved reading position, while selections, focus and open process groups stay mounted. Opening and scrolling long sessions no longer grow linearly with loaded history (the same patch's Swift WKWebView replay dropped a 2,200-row session from about 46,700 mounted elements to 1,500 and its second-frame time from 65–88 ms to 23–25 ms).
- **A session click dispatches its open immediately.** The open request leaves on the same turn as the sidebar click instead of waiting for a paint; the reveal gate still swaps the body once the target session is ready, and only the latest click is processed.

### Fixed

- **The managed Forge combination works with both GitHub and GitLab.** The managed host merges the `worktree` / `tool-worktree` rows that the Forge and standalone Worktree bundles declare twice, keeping both bundle selections and profile overrides; with Forge enabled, GitLab MR review returns through `glab`, and the review surface shows the actions each provider supports. When the host hook anchor or an official bundle shape drifts, the upstream configuration is kept and the host logs a diagnostic instead of loading a carrier that bypasses mandatory client patches.
- **Forge review drafts and read marks stay with their source.** Drafts, unresolved writes and read marks from different sources in one window no longer mix; legacy records stay under their old keys, each source starts from its own empty records, and only an unknown-result write keeps the upstream verification prompt, whose confirmation applies to that source alone.
- **Notification clicks and deep links no longer get lost to page readiness or write backpressure.** Notification clicks, deep links and resumes share one delivery queue and one page-readiness state; a temporarily refused stdout write is retried with bounds under the same `deliveryId`, a late acknowledgement from a reloaded page cannot consume a newer attempt, and resumes collapse to the latest one.
- **A retired source's late events no longer clear its replacement.** Committed roster retirements carry the old source fingerprint, and the page and Swift browser only act on messages matching the current source; when the identity history is over limit or an old proof is missing they reconcile against the complete healthy roster, and a corrupt or incomplete snapshot never decides a retirement.
- **A manual start is no longer blocked forever after the bundled runtime is exhausted.** Runtime recovery re-reads the writer and the persisted selection under the shared write lock and admits a manual start only after the writer is gone and nothing else blocks it; a rollback releases only its own block and preserves other blocks and pending intent.

## [0.4.6-beta.15] - 2026-12-08

### Fixed

- **Remote plugin namespace handovers no longer wait on each other.** The client gateway registers and revokes `remote.<namespace>` services with Cordis activation, retirement and failed-activation rollback settling outside the global mutation queue; same-name handovers stay ordered and only the involved namespaces are awaited. Unloading or replacing a remote plugin, or rolling back a failed activation, no longer stalls while a service and its dependents wait on each other.

## [0.4.6-beta.14] - 2026-12-08

### Changed

- **Streamed replies advance with actual arrivals.** Dense increments request the next frame as they arrive, and a single tail timer covers a pause; sparse increments, new attempts and non-streaming frames keep upstream's three paint opportunities, while control events and settlement publish synchronously. Typing and scrolling stay steady during long replies, and frames are no longer requested for text that has not changed.
- **Idle pages stop redrawing on a timer.** The idle render heartbeat is gone: frame samples and scheduling evidence are scoped to liveness reads after dispatch, while timeout, cancellation and source-failure details still travel through the boot graph and authority reads. Pages wake less and spend less power when the window is hidden or idle for long.
- **Long sessions show readable content first.** A cold open assembles its first batch up to the complete step holding the most recent readable message, together with that turn's prompt and start; when the tail has no readable message the full tail is kept, and the rest of the history backfills forward. Remote long sessions open with readable text instead of waiting for the whole window to assemble.

### Fixed

- **A sidebar drag interrupted by the system no longer sticks.** Reorder writes are authorized by the current drag payload and accepted drop target, and the drag retires independently of click activation, so a dragend the system never delivers cannot lock the sidebar's scrolling, selection or further drags.

## [0.4.6-beta.13] - 2026-12-07

### Added

- **Archive every session in a workspace.** The workspace menu offers “Archive all sessions”, which asks the owning source's host to archive the workspace's sessions in one request; while any session is still running the host archives none. The source reports archived, not archived, failed or unknown as a plain notice, and the view you are reading stays as it is.

### Changed

- **Bundled dsh updated to `0.2.3-alpha.4`.** The sidebar follows upstream with the IM bots panel entry; host identity handshakes use the zero-dependency identity chain, while older runtimes are still recognized through signature evidence.
- **Streamed replies do less repeated rendering.** Transient assistant text publishes only through the conversation event source instead of notifying the unchanged session snapshot a second time; the sidebar rebuilds only affected rows, and ordinary tail growth lands with the size already measured, keeping scrolling and typing steady during long replies.
- **A click on an inactive window takes effect.** The main window and the right-side browser accept the first mouse: one click both brings the window forward and performs the action under the pointer, without activating first and clicking again.
- **Runtimes below the compatibility floor no longer start.** A locally managed dsh runtime below this build's compatibility floor is refused at startup with the exact version and floor.

### Fixed

- **Gateway recovery no longer exposes an outdated runtime.** When metadata is corrupt and the deployment anchor is below the compatibility floor, recovery refuses that runtime before probing or spawning it instead of exposing an incompatible dsh to requests.

## [0.4.6-beta.12] - 2026-12-05

### Fixed

- **Plugin settings always write through their own source.** The public per-instance path is `/api/i/<id>` again, so third-party and built-in plugins read and write settings through the selected source; Swift-managed connections, streams and plugin requests use a source-bound internal path, and a write captured before a host replacement returns `409 instance_replaced` instead of reaching the new host.
- **Optional plugin rows that cannot be adapted are omitted.** When a legacy plugin that needs a host route cannot establish its instance path in the shared page, the instance still boots, only that client row is omitted, and a `bundle-load-failed` diagnostic is published for its source instead of loading it against the page root.

## [0.4.6-beta.11] - 2026-12-04

### Changed

- **Only affected sidebar rows update.** Structure and session state subscribe separately, so completing a session, changing selection or replacing a source refreshes only the related rows; the Dock badge and completion notifications settle per source.
- **New sessions no longer insert a blank placeholder row.** New rows, errors and automatic window changes follow the upstream row motion, while creating a workspace on another source still shows visible confirmation on the button and row.

### Fixed

- **Long-reply Markdown parsing leaves the input thread free.** Assistant text blocks of 8,192 characters or more have their render tree prepared by the page's same-origin Worker, so typing, scrolling and switching sources are not blocked by parsing; when the Worker is unavailable or times out it is rebuilt on demand and the block falls back to its source text, and a single failure stays readable and copyable.
- **An opened conversation lands on its saved position.** The first paint reads the real layout and settles at the bottom or the saved reading position, and background history backfill no longer moves the text being read; switching sources keeps the transcript and sidebar scroll anchors.
- **The composer control row folds to its actual width.** Model and effort labels collapse into the compact button when space runs out, capped by that seat's width, and wrapped or third-party control groups keep their layout.
- **Settings open faster.** General Settings cards mark the divider line instead of relying on a following-sibling selector, so WebKit no longer recalculates the whole card's styles when Settings opens.
- **HTML document previews load in the packaged app.** The preview document's `frame-src` derives from the main page's request origin, so a window loaded from `localhost` no longer falls back to the static preview after the timeout.

## [0.4.6-beta.10] - 2026-12-04

### Changed

- **Recover the current source first.** The page reconciles each source's connection with the sidecar and rebuilds only transfers that actually failed; only a limited number of connections start at a time, with the selected source recovered first and on-screen sources next.

### Fixed

- **Sidebar selection responds immediately.** The selected row paints before the conversation opens; rapid switches keep only the latest navigation, and the view being read stays visible while the connection is established.
- **Keep healthy connections when the window returns.** Returning to the window only expedites a retry that is already waiting; full reconnects remain for system wake and network restoration.
- **Retry when a source rejects authentication.** When the current source rejects authentication for the session connection, the page shows the source name and “Retry authentication”, which reopens only that source's session connection.
- **Restore HTML document previews.** HTML documents opened from a source render through a fixed loopback preview document with its own CSP, so relative assets load; the preview recovers after a load failure or an expired handshake.
- **Keep artifact export tooltips unclipped.** Export uses a compact outline button, the tooltip sits outside the card's overflow, and it hides when the source leaves the visible area.

## [0.4.6-beta.9] - 2026-12-03

### Added

- **Export session artifacts.** On macOS, save the original file from a session or drag it from the artifact card to Finder or another app.
- **Open files from SSH sources in VS Code.** Open a file from its menu or document preview in local VS Code or VS Code Insiders via Remote-SSH.
- **See session to-dos in the menu bar.** The menu bar icon lists recent to-dos from every source with its source name, with waiting interactions ahead of completed unread items; choosing one restores the main window and opens that session. While the window is visible, the session you are reading stays out of the list.
- **Quick Look Office documents.** The File menu, document toolbar and file context menu offer Quick Look previews of `.docx`, `.xlsx` and `.pptx` files from local, SSH and gateway sources. Reads use the owning instance's authorization and one window keeps a single preview.
- **Review GitHub pull requests in the sidebar.** After enabling the official Forge bundle in the instance's plugin manager and restarting, the source header shows the review entry and count and conversation rows show the linked pull request and worktree state; lists, diffs, comments and review submissions still come from that instance's `gh`.
- **Panel entries in “More”, with pinning.** When a source registers panel entries, the sidebar header and icon rail offer “More”: open that source's plugin manager, prepare a creation draft, or unpin an entry into “More” and pin it again from there.
- **Microphone input for voice.** Pages that record can request the microphone; leaving a source ends the recording activity instead of keeping the input open.
- **Pick local files in the right-side browser.** After confirming a user gesture, an upload control opens the file panel and hands the page private copies scoped to that tab's document; if copying fails, the window asks you to check the files and disk space and treats the choice as cancelled.

### Changed

- **Start faster.** The first screen no longer loads syntax highlighting dependencies, the page subscribes to updates as soon as the bridge is available, a managed host that announces its address wakes the probe immediately, and directory listings load when the picker opens.
- **Sidebar rows match upstream.** Workspace session-count badges and resting session timestamps are gone in favor of the upstream row menus, rename dialog and hover status; menus refresh from the owning source and a rename is bound to that source's current instance.
- **Start typing sooner in new workspace sessions.** The workspace plus button shows the composer as soon as it is ready, including when creating a session on another server or in another workspace.
- **Load recent messages first in long remote sessions.** When reopening an SSH or HTTP session without a saved reading position, recent messages appear first and older history loads in the background.
- **Find and drag sidebar sessions more easily.** Search results expand collapsed groups and reveal the matching row. Dragging near the edge scrolls the list automatically.
- **Reduce conversation reflow when toggling the right panel.** The conversation column adjusts its width once while the panel continues its animation.
- **Reserve request capacity for interactions on slow links.** Background requests are limited per source. Waiting requests can retry as soon as the SSH tunnel recovers.
- **Update the bundled dsh to `0.2.3-alpha.3`.** The bundled runtime includes its built-in skill docs. Default local sessions can run `git add` and `git commit` in linked worktrees.

### Fixed

- **Reduce flicker when switching servers.** The current conversation and sidebar stay visible while the selected session opens. A longer wait shows a status message while the sidebar remains usable.
- **Preserve conversation and sidebar scroll positions.** Reopening a long conversation restores its saved reading position when the relevant messages load. Once scrolling begins, background history loading leaves the reading position in place. Repeated switches reuse unchanged sidebar rows and retain each source's scroll position.
- **Improve file picking and drag and drop on macOS.** The window stays responsive while reading attachment details from slow drives or network volumes. Each attachment action is handled separately, including when switching sources.
- **Fix right-side browser sizing and keyboard focus.** The browser panel recovers its display area when the window grows again. Closing a browser tab that has keyboard focus returns focus to the main view.
- **Reduce wakeups and unexpected reloads when the window is hidden.** Caret updates pause while hidden and the composer keeps its focus and selection on restore. Leaving the foreground cancels reloads queued because the interface appeared unresponsive.
- **Fix unread indicators for sessions that finish in the background.** Session completion can update sidebar unread indicators and the Dock badge. Tasks that wait for a subagent and later finish produce fewer duplicate completion notifications.
- **Fix icons and preview images across servers.** Plugin icons and document preview images load from the corresponding server.
- **Protect worktree drafts and nested directories.** The worktree row's plus button can recover an unsent session draft. Removal checks for active nested worktrees and registered workspaces.
- **Keep artifact saving on its window.** If the window loses focus while the file is read, the save panel stays attached to the window that started the action.
- **Bound history loading after a reconnect.** A reopened SSH or HTTP session keeps the compact history budget; when that would drop history, the full budget fills it in before publishing, and paging and gap repair keep the same budget.
- **Restore plugin references and update progress.** Each source's settings page provides the upstream reference provider again, update steps go to that source's controller, and bundle details refresh when the host changes.
- **Show the latest reasoning summary.** Each completed summary is published with its source's render, so the final append no longer leaves an earlier result on screen.
- **Isolate extra plugins the upstream way.** Isolation descriptors are registered before extra bundles load, and package-local chunks stay with their owning carrier.
- **Recover sessions more completely on slow links.** Following the live journal restores missing history, a lost carrier resumes on the next generation, and a fixed opening deadline decides stalls; passive probes no longer advance assistant state.
- **Open browsers for several sources on the same port.** Each forwarding source keeps its own loopback listener and reports ready only once its SSH child serves the private socket; a forced exit closes the listener and reclaims the process group.
- **Stop holding upstream requests after a connection ends.** Withdrawn registrations and early downstream closes cancel reads and upstream requests, and late cleanup only touches its own registration.
- **Keep gateway login and renewal from overwriting each other.** Refreshed cookies are published only after the committed registration accepts them, a same-target renewal keeps its streams, superseded probe results are dropped, and cancelled logins no longer change shared credentials.
- **Recover plugin synchronization for a single source.** Each source's plugin graph, failures and retries are visible in the embedded plugin manager; an opening timeout is reported before the retry, and host plugin changes and manual retries share one graph pipeline.
- **Keep tail follow during input echo and turn status.** When WebKit clamps the offset during echo or status replacement the view keeps following, ordinary appends sample whether the reader has scrolled, and moving focus into older content preserves the reading position.
- **Close pages and record shortcuts.** The default ⌘W goes to the current page's command registry, closing a popup or right-side tab first and the window only when nothing else can close; right-side web content routes keys to its tab's placeholder, recording sends keys straight to the page, and a sidecar restart settles pending recordings once the bridge recovers.
## [0.4.6-beta.8] - 2026-12-02

### Added

- **Export session artifacts.** On macOS, save the original file from a session or drag it from the artifact card to Finder or another app.
- **Open files from SSH sources in VS Code.** Open a file from its menu or document preview in local VS Code or VS Code Insiders via Remote-SSH.

### Changed

- **Start typing sooner in new workspace sessions.** The workspace plus button shows the composer as soon as it is ready, including when creating a session on another server or in another workspace.
- **Load recent messages first in long remote sessions.** When reopening an SSH or HTTP session without a saved reading position, recent messages appear first and older history loads in the background.
- **Find and drag sidebar sessions more easily.** Search results expand collapsed groups and reveal the matching row. Dragging near the edge scrolls the list automatically.
- **Reduce conversation reflow when toggling the right panel.** The conversation column adjusts its width once while the panel continues its animation.
- **Reserve request capacity for interactions on slow links.** Background requests are limited per source. Waiting requests can retry as soon as the SSH tunnel recovers.
- **Update the bundled dsh to `0.2.3-alpha.3`.** The bundled runtime includes its built-in skill docs. Default local sessions can run `git add` and `git commit` in linked worktrees.

### Fixed

- **Reduce flicker when switching servers.** The current conversation and sidebar stay visible while the selected session opens. A longer wait shows a status message while the sidebar remains usable.
- **Preserve conversation and sidebar scroll positions.** Reopening a long conversation restores its saved reading position when the relevant messages load. Once scrolling begins, background history loading leaves the reading position in place. Repeated switches reuse unchanged sidebar rows and retain each source’s scroll position.
- **Improve file picking and drag and drop on macOS.** The window stays responsive while reading attachment details from slow drives or network volumes. Each attachment action is handled separately, including when switching sources.
- **Fix right-side browser sizing and keyboard focus.** The browser panel recovers its display area when the window grows again. Closing a browser tab that has keyboard focus returns focus to the main view.
- **Reduce wakeups and unexpected reloads when the window is hidden.** Caret updates pause while hidden and the composer keeps its focus and selection on restore. Leaving the foreground cancels reloads queued because the interface appeared unresponsive.
- **Fix unread indicators for sessions that finish in the background.** Session completion can update sidebar unread indicators and the Dock badge. Tasks that wait for a subagent and later finish produce fewer duplicate completion notifications.
- **Fix icons and preview images across servers.** Plugin icons and document preview images load from the corresponding server.
- **Protect worktree drafts and nested directories.** The worktree row’s plus button can recover an unsent session draft. Removal checks for active nested worktrees and registered workspaces.

## [0.4.6-beta.7] - 2026-12-02

### Added
- **Export session artifacts.** On macOS, save the original session files or drag them from artifact cards to Finder or other apps.
- **Open files from SSH sources in VS Code.** Use the file menu or document preview to open the file over Remote-SSH in VS Code or VS Code Insiders on your Mac.

### Changed
- **Start new workspace sessions sooner.** After clicking a workspace's plus button, the new session appears as soon as its composer is ready. You can begin drafting sooner when creating a session on another server or in another workspace.
- **Switch between servers more smoothly.** The current conversation stays visible until the target is ready. Long conversations show recent messages first, and the composer can accept drafts while older history loads.
- **Find and drag sidebar sessions more easily.** Search results expand collapsed groups and reveal the matching session row. Dragging near the list edge scrolls the sidebar automatically.
- **Reduce conversation reflows when toggling the right panel.** The conversation column adjusts its width once while the panel slides open or closed.
- **Reserve request capacity for interactions on slow links.** Background concurrency is limited per source. Waiting page requests can retry as soon as the SSH tunnel recovers.
- **Update the bundled dsh to `0.2.3-alpha.3`.** The packaged runtime retains built-in skill documentation. Default local sessions can run `git add` and `git commit` in linked worktrees.

### Fixed
- **Reduce flicker and jumps to the bottom after switching.** Older history loads in batches, and the conversation preserves the reading position once you scroll. The sidebar reuses unchanged session rows and remembers each source's scroll position.
- **Reduce macOS wakeups while the window is hidden.** Caret updates pause while the window is hidden. The composer keeps its focus and selection on restore.
- **Fix unread indicators for sessions that complete in the background.** Session completions can update sidebar unread indicators and the Dock badge while the app is in the background. Tasks that wait for subagents produce fewer duplicate completion notifications.
- **Fix icons and preview images across servers.** Plugin icons and document preview images load from their corresponding servers.
- **Protect worktree drafts and nested directories.** The worktree row's plus button can recover an unsent session draft. Removal checks for active nested worktrees and registered workspaces.

## [0.4.6-beta.6] - 2026-12-01

### Changed
- **Switch between servers more smoothly.** Keep the current conversation on screen until the target is ready. Long conversations load recent messages first, and the composer can accept drafts while older history loads.
- **Find and drag sidebar sessions more easily.** Search results expand collapsed groups and reveal the matching session row. Dragging near the list edge scrolls the sidebar automatically.
- **Reserve request capacity for interactions on slow links.** Limit background concurrency per source. Waiting page requests can retry as soon as an SSH tunnel recovers.
- **Use Git in linked worktrees from default local sessions.** Run `git add` and `git commit` from a linked worktree.

### Fixed
- **Reduce flicker and jumps to the bottom after switching.** Load older history in batches and preserve the reading position once the user scrolls. Frequent sidebar switches reuse unchanged session rows and preserve each source's scroll anchor.
- **Reduce macOS wakeups while the app is hidden.** Pause caret updates and deliver ordinary runtime and update state when the window returns. The composer keeps its focus and selection on restore.
- **Protect worktree drafts and nested directories.** The worktree row's plus button can recover an unsent session draft. Removal checks for active nested worktrees and registered workspaces.

## [0.4.6-beta.5] - 2026-11-30

### Changed
- **The painted view becomes the page-wide state authority** — the page-wide bridge's active source, the page language and the sidebar snapshot publish the painted source rather than the committed selection: a pending switch keeps the outgoing palette, language and first-run gate, a cancelled or failed switch no longer lands the target values first, and a warm-shell reveal is released only after the target conversation body row has rendered (design 05 section 4, 06 section 2).
- **Sidebar hot paths get lighter** — the source projection cache splits out a workspace projection reused across runtime/chrome updates (a blank session on the active source, ghost grace, host member order, archive filter and Git grouping still invalidate their own inputs); the FLIP port drives the hover gate so a selection- or facts-only commit no longer walks row keys; an incoming sidebar scroll is parked once and refined once, yielding to real user input; the blank-ghost ledger moves into its own module (design 05/06).
- **Cross-source scroll anchors yield to user takeover** — switching sources captures the top visible row and offset from the painted sidebar, hit-testing the viewport top edge, positioning gaps in DOM order and skipping ghost placeholders; an incoming sidebar copies the original scroll value on mount and re-applies a hidden-phase clamped position once the first visible layout allows; wheel, scrollbar, keyboard, pointer, touch or the next cross-source selection cancels an in-flight precise alignment (design 06 section 2.2).

### Fixed
- **Extra-row package assets re-root at the claiming source** — upstream compiles `import ... from './assets/x.svg'` into document-relative `plugins/<pkg>/assets/...`, but the N-ctx page document is the control-plane origin, so asset requests hit the root and 404 (the connectors tab's brand icons were the first visible case). The renderer shell injects an `/api/i/<id>` prefix derived from `clientPluginRowClaim(pkg)`'s bundle url at the page module system's `resolveAsset` seam, falling back to identity for unclaimed packages, non-asset references or a claim url without a combo segment; same-id first-load-wins keeps the prefix source and the render factory on one instance. The seam is mirrored into the boot seam types and the repo-level ambient declarations in the same batch (design 09 section 4).

### Docs
- design 05/06/09 update the painted authority, the body-ready reveal, the anchor takeover and their rejected alternatives, and the file budgets ratchet down.

## [0.4.6-beta.4] - 2026-11-30

### Changed
- **Session open and switching wake on demand** — open intent becomes an owner token; a Swift warm click whose target shell is booted and already presents the session publishes selection and reveal in one view snapshot after a paint opportunity, while a cold or different-session target keeps the intent gates and superseded requests settle quietly. Background session opens stagger at 80ms/<=480ms with painted, selected and local sources dispatching immediately, and the serving gate wakes on the ready phase with the terminal grace and deadline intact (design 05/09/14).
- **The HTTP budget prioritizes interaction and bounds background work** — an interaction priority and a two-slot background cap join the pool, a queued background request restores FIFO order after 1s, facts probes / mux baselines / gateway polls / graph rechecks move to the background lane, the mux allows one baseline per connection generation and row digests are cached on the published objects (design 26).
- **Notification delivery batches, indexes and throttles** — journal writes coalesce per task, completions are indexed by session, the journal is flushed before the first dispatch and on hidden, at most two native dispatches are in flight, and concurrent deliveries share one authorization-status query so a notification burst no longer serialises on the main thread (design 19).
- **Resume, pressure and layout grace** — a resume gives the UI a paint opportunity before the watchdog, facts, connections/registry, probes and prewarm run in order; a pressure release records source ownership and returns the candidate to the speculative queue after two normal memory samples; a recently hidden idle Swift shell keeps its layout for 3s and drops it on hide, occlusion, a running session or memory pressure (design 05/14).
- **Browser guest geometry single-flight and Swift no-op skips** — each lease carries at most one frame invoke in flight and commits the latest complete geometry on ack, stopping resends on release; Swift skips equal frame/hidden writes and coalesces window-resize clip refreshes (design 28).
- **The Swift sidecar keeps audit and settings writes off the event loop** — async atomic-write and directory-fsync variants, a Swift-only ordered audit queue (256-event bound, flushed on dispose), and a serialized settings write tail; the frozen Electron path keeps its synchronous behaviour and non-Swift shapes are unaffected (design 17/25 surfaces).
- **Sidebar search body-entry probe** — when the host lacks `sessionQuery` or answers `openAt: never`, the capsule states that only name matching is available and reuses that observation for 30s; a collapse/reopen, disconnect or source generation change clears it and a superseded generation drops late queries.

### Fixed
- **Superseded open requests no longer reject loudly** — when a cold-start click X is followed by Y, or an open is replaced before its first dispatch, the old request settles quietly and row-local errors belong to the newest request; repeated clicks on one session share the in-flight dispatch and A->B->A dispatches only the latest (design 05).
- **The notification completion index stays consistent across reload and eviction** — the index is maintained through enqueue, association, settle, prune and the bounded eviction, and a lost dispatch receipt frees its slot and re-pumps instead of wedging the queue (design 19).
- **Long-session vendor edit groups get behavior locks and an admission record** — five executed-body tests cover the trajectory seat lifetime, the 240-message first-follow window, scroll-bottom metric reuse, the searchable fold write guard and the long-stream deferred publication, each with an unpatched negative control and a synthetic mutation; the 2026-11-30 maintainer ruling admits the six groups without a real-machine-test prerequisite and clears the earlier ruling debts in the same batch (design 09 section 3.6).

### Docs
- design 05/06/09/14/19/25/26/28, the release/acceptance checklists, the probe README, file budgets and TODO update in the same batch, including rejected-alternative sections for the Swift warm switch, layout grace, resume stagger, readiness wake and background scheduling.
## [0.4.6-beta.3] - 2026-11-29

### Changed
- **The bundled dsh baseline rises to 0.2.3-alpha.3 (841f76d3)** — this upstream generation moves to React 19 (`apps/web` react/react-dom ^19.3.1), offers `apply_patch` in the default compositions (`minimal` / `sdk-minimal` excepted), renames the Office-native tools `office_*` → `document_*`, switches voice input to DeepSeek cloud recognition by default, and fills the macOS fullscreen sidebar opaquely; every user-visible feature (cloud voice input, read-aloud, native Office preview, IM chat, connectors, the sidebar conversation) ships as an opt-in bundle, so the default Web composition only gains runtime pipeline rows (shared-texture, script-realm ×2, ui-responsive, ui-slots, ui-primitives, ui-dockkit). Chamber adapts in the same batch: the client specifier moves to `/client`, platform 11 splits from seed 8, `ui-slots` / `ui-responsive` join the covered factories (`uiResponsive` mounted), the isolation wire passes `?flags` through, a 37-entry official opt-in bundle ledger lands with the `verify:opt-in-bundles` gate, C15/C16 touchpoint data, re-pinned browser verbatim locks, the Linux LibreOffice glibc engine mapping, and an engine-name → version comparison in pin alignment (current values are single-sourced from `harness.commit` and `packages/desktop/vendor/dsh/pnpm-lock.yaml`; design 02/08/09/18/25).
- **Hidden shells stop re-rendering for the painted shell's publishes (painted-shell gate)** — a page-level painted fact now gates the sidebar projection, git flags, viewPrefs, search, panel axis, todo prefs and reading seats through one read-through snapshot: a hidden shell keeps its last visible value and reveal reads live in the same render; the 450ms ghost expiry re-renders only the row table; an HTML phase attribute pauses pure-CSS animations while backgrounded; the mux 30s reconciliation joins the unified phase gate (5-minute hidden fallback). Same-source hot opens skip the open-intent round trip when the target shell is settled (design 06 §2.5, design 09 §3.6).
- **Long sessions paint tail-first on open, staging older history in reverse** — opening a long session no longer folds the whole contiguous window in one main-thread task (this machine's twelve largest sessions hold ~345k characters, whole-window parse p50 92ms / p90 301ms): the last two steps fold first, then older history is prepended in 40k-character, step-aligned chunks (measured ~13ms tail, ~15ms per chunk); window semantics (baseSeq, hasMore, projection, submission receipts) still run once over the full window, and a window replacement, teardown, follow drop or an earlier-page arrival cancels in-flight staging; kill switch `globalThis.__dshChamberStagedWindow = false` (design 09 §3.6).
- **Four render candidates ride this batch** — the shortcut modal-cache narrowing, the transcript slot memo, the settled-parse LRU and the streaming reasoning-summary gate, each with offline evidence and execution locks (design 09 §3.6).
- **Gateway seed provisioning splits from apply** — the desktop sync leg no longer uploads and then `POST /chamber/runtime/restart` (one desktop update could SIGKILL every gateway's managed dsh): syncing only fills the seed cache, `GET /chamber/plugins` returns hostState plus one snapshot per package (cache version and the restartPending disk fact), apply stays explicit in the connection card or the settings bridge, and the spawn seeder skips an incomplete desktop-synced residue (design 17 §10.2, design 21 §2.4/§6.2/§6.5/§6.6).
- **The sidebar checkout status capsule retires** — the chamber-only dirty/locked/unknown row capsule is gone: upstream's worktree surface has no such capsule and it only presented a failed Git probe as row state; the dirty/locked facts stay with the removal tooltip and confirmation copy plus the disabled delete button's title (design 06 §4.3, design 08 §3.2).

### Fixed
- **"Live activity outranks completion reminders" becomes the single presentation rule** — row priority is now pending > subagents > running > completed (was completed > running); the official unread bit is a host reading-record comparison (completedTurn > readTurn) that a re-run neither clears nor advances — running masks the dot (completedVisible=false, suppressedBy='running') while the raw bit keeps feeding the row menu and a11y; the N-ctx completion arm no longer disarms on a re-run and the dot returns when the run ends; the todo strip excludes running rows from the completed group; the Dock badge stops re-deriving the priority ladder and consumes the row face's `presented` plus the running set from the aggregate projection (design 06 §4.1/§4.3/§5, design 19 §3.7, INV7).

### Docs
- design 02/05/06/08/09/13/17/18/19/21/25, the checklists (including the new render-perf acceptance checklist), TODO and the i18n record update in the same batch.

## [0.4.6-beta.2] - 2026-11-27

### Changed
- **The bundled dsh baseline rises to 0.2.3-alpha.2 (4b399c39)** — the rc.3 → alpha.2 delta is concentrated in package version bumps plus a few comment-only sources (only four real source files change under `src/`: three comment-only TS files and one python package initializer), and the alpha.2 runtime closure fixes the `EntryValidationError` export break in alpha.1. Chamber adaptation lands in the same batch: host-synced client config for covered/extra rows, the `ui-session-status` first-screen row with its self-mounted HMR remote, HMR live sync as a per-instance `pluginEvents` Remote stream, retirement of the `ui-theme` patch, consolidated Office assets with the pypdf payload, disabled remote-connection/forge-gitlab rows, the official worktree entered record, and the sidebar/layout/seed fork replays (design 02/09/19; current values are single-sourced from `harness.commit` and `packages/desktop/vendor/dsh/pnpm-lock.yaml`).
- **The Node engine range tightens end to end to `^24.22.3 || >=26.13.1`** — gateway `engines`, the installer version floor (parsed as major.minor.patch instead of a fixed 24.9), and the `verify-pin-alignment` cross-checks (root engines, gateway, installer constant, upstream vendor engines, and the `.nvmrc`/payload/workflow `node-version` mirrors) align in one batch and close the old Node 22/24.9 loopholes (design 18; README, DEVELOPMENT and the remote-instance docs follow).
- **Connection lifecycle, intent ownership and the source roster are hardened as one generation** — local start/stop/restart/exhaustion/cancel legs go through one process-group exit proof plus generation health probes, and an unproven writer fails closed (`stop()` returns 409 and never publishes restart-exhausted); manual disconnect is owned by the sidecar for one app session (row-local metadata written atomically, compensation-safe, refused on degraded rosters) and only explicit IPC changes the intent; ready/re-verify/refresh/revoke share one commit entry (accept-then-publish, health probes never re-register, failed auth fails closed, incarnation and transport-generation tombstones); the separate gateway-sync mirror is removed; one committed roster change set drives transport/exec/forward/seed revocation and source retirement, with logical source identity = kind+host+remotePort (an entry-level identityScheme migration keeps existing proofs); manual disconnect becomes session-scoped, mechanism switches keep source history and remount the shell, and remote dsh HTTP 401 maps to the instance-auth hint (design 05/18/21/26).
- **Notifications, attention and completion delivery follow app activation and background completion** — notification focus derives from app activation, background session completions still deliver while the page is not visible, and durable notifications no longer drop on partial rosters; the renderer gains the v3 attention-model notification/attention gates (design 06, design 19).
- **Docs and gates consolidate** — the documentation set slims down and package README contracts land, status records leave code and test comments, CI runs the seed and gateway type checks in typecheck mode, and upstream browser files are verified against the vendor tree (documentation rules and gate-surfaces as the single source).

- **Right-panel open/close no longer reflows the conversation every frame** — docked open/close lands the centre-column track in one frame (the panel keeps its own 300ms transform slide; fullscreen entry/exit semantics are unchanged) instead of easing for 300ms. Running-page A/B (injected instant-track proxy): open p95 62–105ms → 11–17ms, close 111–119ms → 10–15ms, with the ≥50ms-frame and blocking time dropping in step; the one remaining landing reflow and the left-sidebar track are out of scope (design 06 §13, TODO §3.9).
- **The right-panel browser guest spends less on scroll and occlusion detection** — unrelated scrollers (chat and friends) no longer trigger placeholder geometry reads; the occlusion hit test is throttled to ≤10Hz with a trailing catch-up (placeholder geometry still measured every frame), and the overlay-candidate list refreshes on the 100ms re-check cadence with a forced first-frame refresh. Guest position/occlusion/hide semantics are unchanged (design 28 §4.1).
- **Notification-ledger memory and writes are bounded** — the three durable tables (`notifiedRuns`/`pending`/`outcomes`) keep the same per-source window in memory and on disk (the latest 500 sessions, 500 goals for outcomes), so long-lived sources no longer grow with session churn; the page-local watermark no longer counts as durable write evidence and pruning only persists when a durable table row is removed, removing needless full serialisation and writes (design 19 §3.2.4, §3.2.7 ⑩).
- **At most one completion banner per task (the goal is exactly one)** — a completion candidate now waits while the parent turn ended but subagents still run, and is settled silently once they finish (the banner belongs to the wake turn); if a strictly later host `turn/end` identity was absorbed while waiting, it is delivered once under that identity. This removes the duplicate banner pair of the dispatch turn plus the wake turn (design 19 §3.2.3 G4/#13, §3.5).
- **Gateway sources now carry running-subagent evidence too** — the session-state mirror adds three additive optional fields (running descendants, lineage-verified bit, fail-closed retained bit): an old gateway omits them and the decision falls back to presence/unknown (never busy), while an old desktop reading verified && presence > 0 is correct exactly where the running count is positive; upgrading both ends converges (design 17 §10.7, design 19 §3.5 I-12).
- **Facts evidence falls back to the lineage classifier when the shell row has no activity evidence** — facts-only sources (no shell) previously never deferred a completion; the decision and presentation planes now share one three-valued classifier, and the running-descendant count joins the facts row signature, so a busy→idle change is published instead of being swallowed by content dedupe (design 19 §3.5 I-12).
- **The sidebar checkout-row health badge retires** — the chamber-only in-row worktree-invalid / status-unknown chip is removed: the upstream worktree service exposes no such health surface, so the chip merely restated Git probe failures as row state; removal and targeting stay with the action gate and error copy (design 06 §3.2, design 08 §3.2).
### Fixed
- **Chamber host seeds move to the profile fallback layer** — seeds no longer live in the pnpm-managed `profiles/web/node_modules`, so a `dsh plugin add/remove` relink can no longer move client-graph/git-worktree/archive-cleanup/open-in into `.ignored`; every resolve deletes the legacy copy first and re-seeds the fallback, and the desktop local-plugin probe plus the acceptance fixture read the fallback layer (design 09 §3.5, design 02 §2.6).
- **The page-boot store double registration** — the seed already registers `@deepseek-ai/dsh-client-store` when the module system is created, and the composite registered the same id from `COVERED_FACTORIES`, which raised `duplicate factory registration` and aborted the remaining covered factories; the store stays in the dedupe set only, `SEED_PLATFORM_IDS` joins the unsatisfiable-dependency predicate, and the design plus both test directions land in the same batch (design 09 §3.2/§3.5).
- **Source builds lost `process.platform`** — the bundled loader reads `process.platform` in `EntryTree.import`, while Vite folds only `process.env.*`, so every loader entry threw `ReferenceError` and stayed fiberless; the page build defines the same key as upstream `apps/web`, with a regression lock that a commented-out define does not satisfy.
- **Boot conflicts and load failures merge into one report**, durable notifications survive partial rosters, source proofs persist across host restarts, stream-state source epochs stay monotone across retirement, and acceptance entries plus frozen-artifact freshness are repaired.
- **The sidebar skips used titles when naming forked sessions**, and document preview images resolve through each entry's base path.
- **macOS shell** — the phase-plan test passes the active fact, and design 25's crash-disassembly note stays in lockstep with its XCTest lock.

- **The blank new-session ghost slot now really disappears at its deadline** — the local expiry clock only updated its own state and never reached the memoised section render, so the hidden placeholder (a 26px layout slot) lingered until the next projection; the deadline is now published through a section-context version and the row stops rendering immediately, with the slot key scoped by source (cloned instances sharing a session UUID no longer cross sources) (design 06 §2.2).
- **The right-panel browser guest refreshes its first-frame occlusion candidates when mounted inside the page's first 100ms** — the candidate cache clock no longer treats never-queried as just-queried, and a remount resets it too (design 28 §4.1).
- **A page-local-only notification advance no longer schedules a full durable write** — page-local watermark and volatile-track changes no longer count as persistence evidence, and `prune` only persists when a durable table row is removed (design 19 §3.2.4).
- **A hidden legacy subagent row revealed by a gateway presence frame recomputes the parent evidence in the same tick** — activity / pending / cancel / already-stopped status frames all recompute, so the pre-first-baseline fail-closed window cannot read the source as idle and fire one banner early after a restart (design 17 §10.7, design 19 §3.5 ⑧).
- **Persisted completion identities are validated on load** — `completionSeq` / `absorbedSeq` are cleaned field-wise (an invalid value drops the field, never the entry), so a delayed completion still supersedes after a reload (design 19 §3.2.4).
- **An unjudgeable gateway lineage warns once per process** — a lineage that stays unjudgeable after a successful baseline no longer suppresses subagent busy evidence silently (design 19 §3.5).
- **Packaged runtimes keep skill Markdown** — payload pruning no longer deletes the Markdown of runtime skill directories, so skill docs stay readable in packaged builds.
### Docs
- Design documents and progress records update in the same batch: design 02/05/06/09/14/17/18/19/21/25/26/28, the checklists, TODO (boundary register and engineering-debt list) and the i18n record.
## [0.4.5] - 2026-11-16

### Added
- **Local Swift instances bundle the Office skills and the full primary-runtime payload** - the local Swift spawn mounts `dsh-skill-office` and `dsh-tool-workspace-dependencies` through the existing `--patch` overlay and ships the complete `primary-runtime` (node + pnpm + python) with the `office-skills` assets; render/convert/recalculate are carried by the upstream native tools `office_render` / `office_convert` / `office_recalculate`, so the app carries four skill directories (`office` / `office-docx` / `office-pptx` / `office-xlsx`). The first tool call installs the read-only payload into `<DSH_HOME>/dsh-runtimes/dsh-primary-runtime` without rewriting app files; a missing payload or asset lets the host start normally and the capability stays honestly absent. These capabilities serve local instances only: gateway and SSH remote instances do not mount them (recorded in deviations), and clean-machine/packaged acceptance is tracked by the release checklist (design 18 §4.2, design 25 §4.3/§3.2).
- **Settings → General gains a read-only Performance & Memory group (with manual release)** - the resident-source table shows each source's state (active / resident / starting / failed / released), hidden duration and DOM node estimate; the panel footer shows the most recent release source and reason, and each source gets a two-click "Release UI" action. Page JS heap and machine memory only render readings the platform actually provides and show "unavailable" instead of guessing. The group mounts only while debug mode is on, and releasing only tears down the UI shell, never instance processes, tunnels or background jobs (design 15 §D5, design 05 §4.1).
- **Sidebar panel entries of every source render from that source's own registration** - each mounted shell publishes its `sidebar.panellist` snapshot to a page-level singleton (`{id, order, label}`, unknown ids hidden), so a non-active source's header shows its own panel entries; a connected but unmounted source falls back to the fixed default set (clock). A click first activates the target source and then hands a one-shot `selectPanel` intent to that source's own shell: the intent survives across boots, its TTL starts at click time, and the target only calls selectPanel for panels it actually registered (design 05 §2, design 06 §4.3/§4.7, design 09 §3.6).
- **The Settings update entry gains a status indicator and technical details** - the Settings → Client (`__general`) update row renders an icon-only indicator in wide layouts (Tooltip plus aria label, no visible copy): `none` renders nothing, `busy` spins with `aria-disabled`, `available` shows a download glyph and `error` a red dot; a click opens Settings on the "Update" group and the status row stays the only progress surface. Failed-update rows gain a collapsible "Technical details" section (reusing the already-redacted `update.error`, no entry for empty errors); both derive from the update-store projection the page already shares (design 05 §5, design 15 §1, design 25 §7).
- **The `dsh-chamber://open` deep link wakes an existing window** - the new argument-free deep link accepts only URLs whose hostname is exactly `open`, whose path is empty or `/`, and that carry no userinfo/port/query/fragment (every other variant is loudly rejected); the sidecar hands the intent to the Swift shell through the existing brokered host, which restores/activates the existing window and focuses it. On a cold start without a window the existing deep-link buffering path applies and the intent is replayed in order after the sidecar is ready (design 16 §3.1).

### Changed
- **Bundled dsh baseline rises to 0.2.2-rc.3 (38a6a5c9)** - this release spans two upstream generations, rc.1 → rc.2 → rc.3: rc.2 is the 76-release-note interface/contract generation (official forge review surface, named multi-level SubAgent collaboration with the AgentTeam member/task panel, earlier-message loading when scrolling up plus diff rows colored by added/removed and highlighted by file language, configurable model request retry conditions/counts/waits, DeepSeek Search API as the default web search, native Gemini provider with model discovery and reasoning level, native Office tools), and rc.3 adds the `sidebar.session.action` HOC decal seat on the official New Session row and brings the experimental DeepSeek chat-import plugin; the source line, the runtime line, the three `@deepseek-ai/*` fork copies and the release anchors re-anchor in one batch (live single sources = `harness.commit` and `packages/desktop/vendor/dsh/pnpm-lock.yaml`). Chamber adaptations land in the same batch: the chamber sidebar declares and renders the `sidebar.session.action` seat the same way upstream does, the Office startup/bundle rows follow rc.2's asset surface and Config, session-stream auto-recovery re-anchors on `ISessions.binding(id)`, the chat-import upload route gets a two-anchor base patch in the plugin load seam, and the Swift shell's window drag region plus "paste and match style" align with rc.2 semantics (design 02 §3.1, design 09, design 19).
- **The right-sidebar Browser moves to a Swift-native guest carrier (one child `WKWebView` per tab)** - the 0.4.4 system-browser launcher and the v2 iframe carrier retire as a generation: every tab occurrence owns a child `WKWebView` the Swift shell holds (its own web content process, a non-persistent `WKWebsiteDataStore` keyed by (source identity, workspace key)), and the renderer keeps only the upstream address bar/history/store/title/restore/failure bar and placeholder geometry; the eight upstream UI files stay byte-verbatim behind SHA-256 locks and `BrowserPage` is the only fork-diff carrier file. The target site's XFO/`frame-ancestors` no longer white-screens and an in-site `_blank` opens a new tab in the panel (rate-limited to 6 per 60s per tab occurrence); the only behavioral difference remains the SSH reverse proxy (forward wire raised to v3, logical URL kept apart from the alias projection, tab close releases the consumer), and the desktop CSP narrows `frame-src` back to `blob:` (design 28 §1/§3/§5/§9, ADR-0004).
- **N-ctx shells become keep-all residents** - every source shell the user opened stays mounted for the page lifetime and the old "keep at most 1 hidden shell plus a 60s reclaim" mechanism is deleted; speculative shells (idle warm-up / first-screen harvest) still occupy one background slot. Release now has only explicit paths (source retirement, boot failure, 135s stall, overlay abandon, harvest eviction, manual release, a hard cap of 12, platform memory pressure), and the pressure valve samples machine-available memory every 30s (`constrained` keeps at most one most-recently-used resident shell, `critical` releases every releasable shell, two consecutive readings per tier with 250ms staggered work). The cost is recorded honestly: per-shell byte memory is unreadable in a single-renderer architecture and under `critical` an unsubmitted draft in a background shell can be lost with its release (design 05 §4.1).
- **The Electron flavor is frozen and archived; macOS Swift is the only shipped flavor (breaking, distribution scope)** - the Electron main entry/edges/preload move into `packages/desktop/electron/` as an archive (files kept and revivable; scope and revival checklist in `docs/progress/electron-frozen.md`), and the Electron packaging/update legs, the Windows/Linux desktop legs and Electron-only tests are frozen; releases produce only Swift and gateway artifacts, so macOS Swift users are the only desktop users still receiving this version (macOS Electron and Windows/Linux users stay on 0.4.4). The shared sidecar business core, host contracts and code shared with the Swift leg stay maintained; revival needs the scope reopened (AGENTS.md, design 25).
- **The update channel becomes a user preference: subscribe to beta updates from Settings** - the version suffix no longer decides the channel; native release builds inject both the stable and the rolling beta appcast URLs at assembly time, and at runtime the Settings → General "Receive beta updates" switch (or `DSH_CHAMBER_UPDATE_CHANNEL=beta`) chooses between them, defaulting to stable - so a beta build also follows the stable channel by default and a beta subscription survives version changes once enabled. In older builds that injected no dual-channel feed the switch is disabled and explains why (design 25 §7, design 15 §2).
- **Bundled runtime pins align with upstream (Node 24.21.0, pnpm 11.28.5)** - the primary-runtime payload's Node rises to 24.21.0 (the archive sha256 is taken verbatim from the upstream pin lock) and the embedded pnpm to 11.28.5; the payload lock, lockfile and third-party notices refresh in the same batch. User-visible surface = the bundled Node/pnpm versions and the runtime version row.
- **Hidden or occluded windows stop advancing foreground rendering, polling and compensation** - the Swift shell dispatches `dsh-chamber:shell-visibility` to the page on visibility changes (`{visible, occluded}`, covering orderOut/minimize/Cmd+H/losing key/occlusion and another visible Space/restore/navigation replay; identical values are deduplicated and a dispatch failure is loud without blocking), and the page combines it with page visibility into the unified foreground phase gate `background-phase.ts#shouldRunBackgroundPhase`: polling, the render watchdog, keep-awake, notification suppression, the resident-shell memory pressure valve and recovery compensation (a 250ms dedup window) all go through that gate, and a visible-and-unoccluded recovery edge compensates once through the same window. keep-awake tightens to "setting on and window visible" before holding `ProcessInfo.beginActivity`, and the native drag-pasteboard poll and render watchdog also stop (design 25 §5.7, design 14 §D1).
- **Duplicate fact frames and per-second jitter are eliminated** - the device-fact observers on both the gateway and the direct mux sides now dedupe content summaries at a single `emit()` exit: frames that carry only an advancing cursor or lastEventAt while the row wire content and source-level rendering/decision inputs (hostState/serviceable/mode/stale) are unchanged are no longer published; the rendering field `factAt` in the runtime report signature is quantized to 1s buckets (the raw `factAt` still enters reports and evidence anchors verbatim). User-visible surface = fewer per-frame badge and sidebar re-renders and lower App-commit and battery cost in multi-source pages, with the identity/projection signature paths converged in the same batch (design 14).
- **A multi-shell page keeps one copy of the theme sheets and the icon sprite** - `ui-theme` previously installed its eight theme stylesheets and icon sprite once per instance shell (hidden shells never uninstalled them); the patch now hangs the registry on the document behind `Symbol.for` so it is shared across shells and removed only when the last owner's refcount drops, with a shared sprite markup map and identical-theme reapplication as a no-op (a cross-shell `theme/change` is last-write-wins). Document-level stylesheets and SVG symbols no longer grow linearly with the shell count (design 09 §3.6).
- **First-screen size drops because simple-icons moves to its ESM entry** - the vendor icon table previously pulled every icon into the composite first-screen graph through the CJS entry; vite now resolves the bare `simple-icons` specifier to the package-declared `exports["."].import` ESM entry before general `require` resolution (`resolveSimpleIconsEsmEntry`, failing loud when the entry is missing or points at a nonexistent file). The same-worktree A/B measured a -60.8% raw entry size and -72.1% gzip in the chamber entry; only that entry changes and icon rendering is unchanged (the budget thresholds were not re-based on this drop).
- **Chat scroll geometry, sidebar row motion and instance-proxy parsing no longer recompute every frame** - `ui-chat` scroll delivery collapses to one geometry read per frame (`onScrollEnd` flushes synchronously first, detach cancels, synchronous fallback without rAF); the sidebar's hover-gated subtree scan only runs when the row-key sequence changes and the FLIP row-motion animation sets a 250ms minimum gap between start batches, gating `data-hover-gate` only on rows moving this frame that were not under `:hover` during the scan. In the same batch, WebSocket frame scanning is no longer byte-by-byte: a non-CLOSE frame skips its payload in one step (cross-chunk frames only subtract the remaining length), while CLOSE still takes the byte path for the close code.
- **Native shell window geometry aligns with the upstream viewport** - the content area uses the upstream desktop viewport of 1280×792 with a 520×572 minimum (the upstream frame of 1280×820 / 520×600 minus the 28pt title bar), with `WindowMetrics` as the single size source and the traffic-light/title-bar relayout in the same batch (design 25 §5.6).
- **Background update checks run once on foreground/wake, and installing exits full screen first** - the existing noteActivity criteria (phase gate plus at least `SUScheduledCheckInterval` (600s by default) since the last completed check plus a 60s merge window) now also trigger one `checkForUpdatesInBackground`, with the check period and backoff unchanged; "Restart and install" prepares a full-screen exit before running (single criterion = the shell's full-screen flag, waiting at most 5s) and returns the stable `fullscreen-timeout` code for the page to offer a retry (design 25 §7).
- **Checkout rows and the worktree dialog converge** - the checkout row's "modified / locked / unknown" state appears only while the row's actions are revealed (the pill moves into the host-owned `data-git-occupant` container, leaving a neutral branch glyph and count badge at rest); the new-worktree dialog reads branch candidates live on open through the new read-only `gitWorkTree/branches` (same gate stack as `previewCreate`, explicit errors rather than an empty array, falling back to `snapshot.branches` on a 404 from an old host); and new-session/`gitWorkTree/enter` triggers force one session-list reread, so a new id reaches the shell in one RTT and the reveal settles immediately (design 08 §2.1/§4.1).
- **Managed hosts inherit the user's login-shell environment (rc.2 alignment)** - Dock/Finder launches only inherit the session manager environment; both desktop entries now perform one process-level read (the account's login shell → `/bin/zsh` → `/bin/bash` → `/bin/sh`, running `<shell> -ilc` around `command env -0`), and the shell's values override inherited ones except probe environment keys, probe session variables and the `DSH_*`/`ELECTRON_*` namespaces. The control plane and window construction do not await it; a single candidate gets 10s by default, timeouts/aborts move to the next candidate, and total failure falls back to the inherited environment with per-line warnings; gateway/standalone do not read it (design 02 §3.1).
- **System logout/shutdown is no longer blocked by the quit confirmation** - `NSWorkspace.willPowerOffNotification` sets the sessionEnding gate on arrival: the first line of `applicationShouldTerminate` exempts that gate and lets the system proceed instead of showing the quit confirmation or making the system wait on `.terminateLater`; `didBecomeActive` resets it afterwards, and the normal quit confirmation and in-flight decision merging semantics are unchanged (design 14 §D2).

### Fixed
