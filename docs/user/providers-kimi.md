# Kimi Code

T3 Code runs Kimi's own local server, the same one Kimi Code Desktop uses. Both read `~/.kimi-code`, so a session you start in T3 Code shows up in the desktop app and the other way around.

## Set up Kimi Code

1. Open **Settings → Providers**, choose your environment, and enable **Kimi Code**.
2. Install [Kimi Code](https://moonshotai.github.io/kimi-code/) and sign in (`kimi login`). Leave **Binary path** blank to use `kimi` on `PATH`.
3. T3 Code connects to a Kimi server that is already running when it finds one, and starts its own otherwise.

**Reuse a running Kimi server** is on by default. T3 Code reads the server registry under the Kimi home directory, checks which entries are still alive, and connects to the oldest live one — so it shares the process Kimi Code Desktop or another T3 Code instance already started. Turn it off to always start a separate server.

- **Home**: Leave **KIMI_CODE_HOME path** blank to share `~/.kimi-code`. Set it to keep an instance's sessions, models, and MCP servers separate.
- **Server port**: `0` lets the operating system pick one. Kimi's own default is `58627`.
- **Sign-in**: T3 Code reads the account Kimi already has. It never asks for or stores Kimi credentials.

## What you get

Because T3 Code speaks Kimi's own protocol rather than a generic agent protocol, threads carry everything Kimi records:

- **Live transcript**: assistant text, reasoning, tool calls, and tool output stream as Kimi produces them.
- **Approvals and questions**: Kimi's permission requests and questions appear in chat. Kimi's `manual`, `auto`, and `yolo` permission modes are enforced by Kimi itself; T3 Code never answers one for you.
- **Steering**: Send a message while a turn runs and Kimi reads it into the running turn.
- **Stop**: Stop cancels the running prompt through Kimi's own socket.
- **Models**: The model picker lists Kimi's catalog with each model's context window.
- **Usage**: The context meter follows Kimi's reported context tokens.

## Limits

- **Forks and conversation rollback** are not wired yet. Checkpoint rollback still restores your files; the next message continues in the same Kimi session.
- **Subagents**: Kimi runs them, and their turns appear in the transcript, but T3 Code cannot yet stop or steer a subagent on its own.
