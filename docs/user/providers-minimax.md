# MiniMax Code

T3 Code runs MiniMax Code's app server, the runtime MiniMax Code Desktop uses. Both read `~/.minimax`, so sessions, models, skills, and MCP servers are shared with the desktop app and the `mcode` CLI.

## Set up MiniMax Code

1. Open **Settings → Providers**, choose your environment, and enable **MiniMax Code**.
2. Install [MiniMax Code](https://agent.minimax.io) and sign in (`mcode login`). Leave **Binary path** blank to use `mcode` on `PATH`.
3. Pick your **Account region**: `cn` for agent.minimax.cn, `global` for agent.minimax.io.

- **Home**: Leave **MINIMAX_DATA_DIR path** blank to share `~/.minimax`. Set it to keep an instance's sessions and settings separate.
- **Sign-in**: T3 Code reads the account MiniMax Code already has.
- **Sign-in mode**: Leave **Sign-in mode** on **Default (remote-oauth)** to keep the app server's own default. Pick **Desktop** to pass `--auth-mode desktop`.

## What you get

- **Live transcript**: The prompt's own stream carries MiniMax's assistant text, so replies appear as they are produced.
- **Thinking and tools**: MiniMax reports thinking, text and tool calls on the same message. Each becomes its own row, so a turn that only ran commands still shows what it thought and ran.
- **Approvals**: MiniMax's pending permission requests appear in chat and wait for your answer.
- **Steering and stop**: Both go through MiniMax's own session routes.
- **Native forks**: Forking uses MiniMax's `session/fork`.
- **Models**: The picker lists MiniMax's catalog with each model's context window and thinking variant.

## Limits

- **Conversation rollback** is not wired yet. Checkpoint rollback still restores your files.
- **Questions**: MiniMax asks through its questionnaire routes, which T3 Code does not surface yet.
- **Subagents**: MiniMax runs them, but T3 Code cannot yet stop or steer one.
- **One process per thread**: T3 Code starts a separate app server per thread, so two threads never share a MiniMax process.
- **Stop reason**: Stop sends no reason to MiniMax, so the app server records its own default.
- **Attachments**: An attachment T3 Code cannot resolve to a saved path is left out of the request, and the prompt text says so.
- **Subagent usage**: Token usage reports the main agent's counters only; the app server keeps no separate ledger per subagent.
