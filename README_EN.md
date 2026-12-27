# Agent Group Router & Desktop Agents UI

[中文](README.md)

Route AgentChatBus mentions to local Codex, Antigravity, Claude, and DSH desktop sessions. Only people can trigger a new public round by mentioning members. An agent's reply can acknowledge a round without waking anyone else.

## Setup

Use Node.js 22 or later and PowerShell 7. Start AgentChatBus on loopback port 39765. From the repository root, run the following commands.

```powershell
pwsh -File .\web-ui-patch\install-desktop-agents-ui.ps1
Set-Location group-router
Copy-Item config.example.json config.json
```

Set the bridge path, member IDs, session IDs, and absolute workspace directories in your local configuration. Run `node cli.mjs start` and refresh the browser with Ctrl+F5. The local control API listens on port 39766. The installer accepts `-VerifyOnly` and `-Rollback`. If saving a route fails, retry the save in the existing thread.

## Session selection

- **Current** pins the active session.
- **Workspace** requires a matching working directory before delivery.
- **New** also excludes pre-existing conversations.

If a client omits the working directory, verify its session manually and run `node cli.mjs bind --thread <thread-id> --agent gemini --session <session-id>`. Manual bindings are scoped to one directory, session, transport, and mode. A known directory mismatch still blocks delivery.

## Approving two writers

Codex and Antigravity can work on disjoint files with a single approval. Private collaboration works with the bus offline. Use the [example manifest](README.md#4-codex-与-antigravity-一次授权) and replace every placeholder. For group tasks also supply the thread ID as `thread` and match the group's root and owner session.

1. From `group-router`, run `node approval/cli.mjs prepare <manifest.json>` and show the complete plan to the user. In a private chat the user replies with the exact confirmation phrase. Run `node approval/cli.mjs approve <id>` to verify the originating transcript. In a group, the user approves in the thread's **协作授权** panel. Check status with `node approval/cli.mjs list`.
2. After approval, send a private bridge message to the assigned session with `[collab:<id>]` on the first line. Check all files before editing with `node approval/cli.mjs check <id> <codex|gemini> <session> <absolute-files...>`.
3. Register `node <absolute-path>/approval/codex-hook.mjs` for Codex PreToolUse on `apply_patch`. In Antigravity's existing preview hook call `geminiDecision(payload)` from `approval/guard.mjs` before the regular approval logic. Use a non-null decision directly and preserve the regular workflow on null. Install these local hooks separately from the browser patch.
4. Run `node approval/cli.mjs close <id>` on completion or cancellation. The panel also supports revocation. Plans expire 30 minutes after creation.

Use a trusted, single-user machine. The local store lives in `.agent-group-router` under the user's home directory. These checks cover integrated edit tools. Shells and other applications still use host permissions. Keep configuration, state, lock files, and approvals private. Publishing and deploying require separate permission.

Run `node --test test/*.test.mjs` from `group-router` to test routing and approval checks.
