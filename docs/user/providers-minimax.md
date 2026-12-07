# MiniMax Code

T3 Code runs MiniMax Code's app server, the runtime MiniMax Code Desktop uses. An instance without channel models reads `~/.minimax`, so sessions, models, skills, and MCP servers are shared with the desktop app and the `mcode` CLI.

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
- **Subagents**: A delegated MiniMax agent appears as a subagent in the thread, with its own transcript you can open and read while it runs.
- **Models**: The picker lists MiniMax's catalog with each model's context window and thinking variant.
- **Next-message suggestions**: After a turn you started finishes, MiniMax predicts your next message and T3 Code shows it in the empty composer; press `Tab` to take it. Turn it on in **Settings → Labs**. MiniMax Code decides on its own whether to predict, so switch it off there too (`/suggestions off`, or `promptSuggestion.enabled` in MiniMax Code's `config.yaml`) to stop the extra request.
- **Token ledger**: Each turn's token totals come from MiniMax's own usage ledger, so a turn that ran a tool loop sums every model call it made instead of reporting the last one, and cache writes, reasoning tokens and model ids are reported too.

## Models from a channel

MiniMax Code has no endpoint environment variable; its providers live in the app server's data directory. T3 Code therefore runs an instance that uses channel models in a data directory it owns, never in `~/.minimax`:

1. Add a channel with its endpoint and credential under **Settings → Providers → Channels**, then fetch its models.
2. On the MiniMax Code instance, open **Models → Channel models** and add the models to use.

Each channel becomes a `custom_provider:t3-<channel>` entry in that directory. T3 Code copies `~/.minimax/config.yaml` there on every launch, so MiniMax's own models and settings keep working, but it never writes the original file. The channel's credential is written into that copy, as MiniMax Code stores provider keys in its own config. Threads on that instance use the copied directory, so their sessions, agents, and skills are not shared with MiniMax Code Desktop. Removing every channel model returns the instance to `~/.minimax`.

Channels with the Gemini-native protocol are not offered: the app server has no Gemini wire format.

## Limits

- **Conversation rollback** is not wired yet. Checkpoint rollback still restores your files.
- **Questions**: MiniMax asks through its questionnaire routes, and T3 Code shows them as question cards you answer in the thread.
- **Subagents**: MiniMax runs them and T3 Code shows them, but it cannot yet stop or steer one.
- **One process per thread**: T3 Code starts a separate app server per thread, so two threads never share a MiniMax process.
- **Stop reason**: Stop sends no reason to MiniMax, so the app server records its own default.
- **Attachments**: An attachment T3 Code cannot resolve to a saved path is left out of the request, and the prompt text says so.
- **Subagent usage**: Token totals cover the thread's own session. MiniMax records a subagent's calls under the subagent's own session, so they are not summed into the thread's totals yet.
