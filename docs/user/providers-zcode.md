# ZCode

T3 Code runs ZCode's app server, the same bundle ZCode Desktop ships. Both read `~/.zcode`, so sessions are shared with the desktop app.

## Set up ZCode

1. Open **Settings → Providers**, choose your environment, and enable **ZCode**.
2. Install [ZCode](https://github.com/zai-org/ZCode) and sign in (`zcode login zai` or `zcode login bigmodel`). Leave **Binary path** blank to use `zcode` on `PATH`.
3. Start a thread. T3 Code launches the app server and answers the runtime preferences ZCode asks for before it materializes a session.

ZCode Desktop's own bundle provides the `zcode` command on macOS, so a desktop install is enough. On a machine without the desktop app, install the CLI package instead and point **Binary path** at it.

- **Home**: Leave **ZCODE_DATA_BASE_DIR path** blank to share `~/.zcode`. Set it to keep an instance's sessions, credentials, and plugins separate.
- **Sign-in**: T3 Code reads the account ZCode already has, including your GLM Coding Plan.

## What you get

- **Live transcript**: ZCode streams assistant text and reasoning as deltas, plus tool calls and their results.
- **Approvals and questions**: ZCode's permission requests and questions appear in chat and wait for your answer. ZCode enforces its own `build`, `edit`, `plan`, `yolo`, and `guarded` modes.
- **Native forks**: Forking a thread uses ZCode's own `session/fork`.
- **Stop**: Stop ends the running turn through ZCode.
- **Context**: The context meter reads ZCode's reported context usage and window.

## Limits

- **Steering** is not supported: ZCode queues a message but does not read it into a running turn.
- **Conversation rollback** is not wired yet. Checkpoint rollback still restores your files.
- **Subagents**: ZCode reports them, but T3 Code cannot yet stop or steer one.
