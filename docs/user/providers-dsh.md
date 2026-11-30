# DSH

T3 Code runs DeepSeek Harness through its mobile API, which the `dsh-mobile-plugin` headless host serves. The host composes the same `dsh-base` and `dsh-web-app` bundles DeepSeek Harness Desktop runs, against the same `~/.dsh`, so sessions are shared with the desktop app.

## Set up DSH

DSH needs two pieces: the harness itself, and the mobile host that exposes its API.

1. Install [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). Leave **Binary path** blank to use `dsh` on `PATH`.
2. Add the mobile host to a DSH profile:
   ```bash
   dsh plugin --profile web add dsh-mobile-plugin
   ```
3. Pair a device to mint a credential:
   ```bash
   dsh-mobile-plugin-pair
   ```
   Copy the credential it prints.
4. In **Settings → Providers**, enable **DSH** and paste the credential into **Device credential**.
5. Set **Mobile host binary** to `dsh-mobile-plugin` (or its full path).

- **Home**: Leave **DSH_HOME path** blank to share `~/.dsh`.
- **Host port**: `0` lets the operating system pick one. The plugin's own default is `51887`.
- **Sign-in**: T3 Code reads the account and model providers DSH already has.

The credential is scoped: it grants the permissions the pairing flow issued, and you can revoke it from DSH at any time. T3 Code stores it as a secret and sends it only to the local host.

## What you get

- **Live transcript**: assistant text, reasoning, and tool calls stream from the session stream.
- **Approvals and questions**: DSH's requests appear in chat and wait for your answer, correlated by the host's own request id.
- **Stop and forks**: Both use DSH's session routes.
- **Models**: The picker lists DSH's providers and their models.

## Limits

- **Steering** is not supported: DSH queues a message but does not read it into a running turn.
- **Conversation rollback** is not wired yet. Checkpoint rollback still restores your files.
- **Reasoning** never leaves the DSH host, so T3 Code shows it only if your DSH build forwards it.
- The mobile host must be installed and paired before DSH appears as available; without a credential T3 Code reports what is missing instead of failing the thread.
