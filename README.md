# fumikiri

fumikiri (踏切) is Japanese for a railway crossing: while the gate is down you wait, and when it opens you go on.

fumikiri watches the usage limit of AI coding tools and pauses the work before the quota runs out. When the quota resets, the work resumes from the same place.

> Work in progress. With a real login, usage data arrives and waiting and resuming work on screen. Waiting several hours for a real reset has not been tested yet.

Claude Code is the first supported tool. The decision logic is separate from the tool-specific part, so other tools can be added later.

- `claude-code/`: the plugin for Claude Code. Everything that Claude Code loads is in this folder.
- `claude-code/core/`: decides whether to pass or wait, from the usage, the threshold and the reset time. It does not depend on Claude Code.
- `schema/`: the format of the usage file that other programs read, and the contract for a server that shares it between machines
- `fumikiri-server/`: a reference implementation of that server. It is not part of the plugin. It can also [show the usage to MCP clients](fumikiri-server/README.md#reading-the-usage-over-mcp), such as Claude.

## Installation

At the prompt of a Claude Code session in a terminal:

```
/plugin install fumikiri --marketplace ynny-github/fumikiri
```

Answer `y` to add the marketplace, then choose a scope. The mod is active in that session at once, and in every session started afterwards. From a shell, `claude plugin install fumikiri --marketplace ynny-github/fumikiri` does the same. In the desktop app, where `/plugin` does not run, click + next to the prompt box, then Plugins, Add marketplace with `ynny-github/fumikiri`, then Add plugin.

To run it from a checkout instead, start Claude Code with `claude --plugin-dir /path/to/fumikiri/claude-code`.

It needs Claude Code 2.1.275 or later.

### Upgrading from quota-gate

fumikiri was called quota-gate up to version 0.3.0. If quota-gate is installed, do not run the install line above: it would add the marketplace a second time. Instead, type `/plugin marketplace update quota-gate` (or run `claude plugin marketplace update quota-gate` in a shell) and start a new session. Do not wait for this to happen by itself: Claude Code updates only official marketplaces on its own, unless you turn on auto-update for another one in the Marketplaces tab of `/plugin`. The new session loads fumikiri 0.4.0 in place of quota-gate, and quota-gate is gone. The `/gate` command is now `/fumikiri`, and `relax` is now `threshold`.

Your thresholds and the recheck interval carry over. The usage that sessions on this machine share starts afresh with the next response. On your machine the marketplace keeps the name `quota-gate`, so the plugin is listed as `fumikiri@quota-gate`; that is fine. Removing the marketplace and installing again instead would delete your settings.

The usage file for other programs moves to `~/.local/state/fumikiri/claude-code.json`. The old file at `~/.local/state/quota-gate/claude-code.json` is not updated anymore, so point other programs at the new one and delete the old file.

## How it works

Right before each model request, fumikiri checks the usage. If the 5-hour quota has reached 80% or the weekly quota has reached 90%, it holds the request. This applies to interactive sessions, `claude -p`, subagents and compaction (both `/compact` and automatic). It does not hold `/btw` or the naming of the session title: those requests do not go through the step it watches.

What happens to a held request depends on the mode. Nothing is asked either way.

- **wait** (the default): waits until the quota resets, then continues from the same place. `claude -p` prints nothing while it waits: it looks paused until the quota resets.
- **stop**: stops without sending the request, and does not resume by itself. The answer says why and when the quota resets. In an interactive session, type `continue` to pick up where you left off; before the reset, that stops again. A stopped subagent answers its parent with the same text, and the parent's next request is stopped too. Compaction is skipped with one line saying why, and the conversation stays as it is until the next request goes through. `claude -p` prints the answer and exits with code 0, the same as a finished request, so a script has to look at the output: it starts with `fumikiri stopped here without sending the request`, and with `--output-format json` that is the `result` field.

You can set the mode in three places. The first that is set wins.

1. `/fumikiri mode stop` or `/fumikiri mode wait`, typed in the session: for that session only. Typing `mode stop` while a request waits stops it at once.
2. The environment variable `FUMIKIRI_MODE`, for one run: `FUMIKIRI_MODE=stop claude -p "..."`.
3. The plugin section of `/config`, for every session.

A value that is neither `wait` nor `stop` is ignored, and the next place is tried.

While waiting, it checks whether the quota has reset every 10 seconds for the first 10 minutes, every 30 seconds for the rest of the first hour, and every 5 minutes after that. The wait ends at the reset time either way, and `/fumikiri` commands and Esc take effect at once. Esc stops the wait, but your next request is held again until the reset.

Usage data comes with each response, and sessions of the same user on one machine share the latest reading. A new session starts from the reading that earlier sessions saved: if that is already at the threshold, its first request waits for the reset. Without a saved reading, the first request goes through and brings the data. A request that is refused because the quota ran out also brings usage data, so the next request waits for the reset. If a subscription login gets no usage data, requests are held and one is let through every 10 minutes to check again; in stop mode they are stopped instead, until that check is due. Logins that do not use a subscription quota are never held: an API key set directly or through an `apiKeyHelper`, an Anthropic Console account (`claude auth login --console`), and Bedrock, Vertex and Foundry.

## Commands

| Input | Effect |
| --- | --- |
| `/fumikiri` | Shows the usage and why the session is waiting |
| `/fumikiri threshold 95` | Sets both thresholds of this session to 95% until each quota resets |
| `/fumikiri threshold 5h 95` | Sets only the 5-hour threshold of this session to 95% until it resets. `weekly` works the same, and `5-hour` is accepted too |
| `/fumikiri reset` | Restores the normal thresholds |
| `/fumikiri release` | Stops holding this session until the quota it is waiting for resets |
| `/fumikiri mode stop` | Makes this session stop at the threshold instead of waiting. `mode wait` makes it wait again, and `mode` alone shows the mode in effect and where it comes from |

`threshold`, `reset`, `release` and `mode` work only when a person types them in that session. You can type them while it waits. The last command wins: `threshold` after `release` holds the session again at the new threshold, and `release` after `threshold` lets it through. A command that names one window leaves the other as it was.

You can change the thresholds, the recheck interval and the mode in the plugin section of `/config`.

## Usage file for other programs

After a response, fumikiri writes the usage to `~/.local/state/fumikiri/claude-code.json`, so that other programs of the same user on the same machine can read it. On Windows the file is `%LOCALAPPDATA%\fumikiri\claude-code.json`.

```json
{
  "schemaVersion": 1,
  "updatedAt": "2027-01-01T00:00:00.000Z",
  "windows": {
    "five_hour": {
      "percentUsed": 7,
      "resetsAt": "2027-01-01T04:40:00.000Z",
      "observedAt": "2027-01-01T00:00:00.000Z"
    }
  }
}
```

The weekly window is `seven_day`. A window without usage data is left out. The format is defined in [schema/usage.v1.schema.json](schema/usage.v1.schema.json).

If you read this file:

- Check `schemaVersion`, and do not use a version you do not know. It goes up when a field is removed, renamed, or changes meaning or unit.
- Ignore fields you do not know. New ones can appear without a new version.
- Treat a window as out of date once `resetsAt` has passed. Nothing updates the file while no session gets a response.

The file is replaced in one step, so you never read half of it. It is written when a value changes, and otherwise at most once a minute per session. fumikiri itself never reads it, so editing it does not affect what is held. If you use several accounts on one machine, they all write to this one file.

## Sharing usage between machines

If you use the same account on several machines, they can share their usage through a server. A machine then knows about the quota before its first request, even if all of it was used somewhere else. This is off until you set a URL.

1. Get a URL from a server that follows [schema/remote.v1.md](schema/remote.v1.md). You can run [fumikiri-server](fumikiri-server/), or write your own. Use a separate URL for each account: fumikiri cannot tell accounts apart, and holds one for the other's usage if they share a URL.
2. On every machine, set the same URL, and the key if the server needs one. Type `/plugin`, select fumikiri in the Installed tab, and choose Configure options. The key is not in `/config`, because it is stored apart from the settings. Or use the environment variables `FUMIKIRI_REMOTE_URL` and `FUMIKIRI_REMOTE_KEY`.
3. Type `/fumikiri`. The last line says whether sharing works, or what is wrong.

The environment variables come before the settings. A URL from the environment is never used with the key from the settings, because that key was saved for another server.

fumikiri sends the percentage used, the reset time and the time of the reading for each window, and nothing else about you or your work. It reads from the server before the first request of a session, and at most once a minute while a request waits. It writes after a response when a value changed, and otherwise at most once a minute. For each window, the newer reading counts. Readings from the future, and windows that have reset, are ignored, so keep the clocks of your machines in sync.

If the server does not answer within 3 seconds, or returns something broken, fumikiri goes on with what this machine knows and tries again a minute later at the earliest. A wait ends at the reset time even if the server is gone by then.

Anyone who can write to the URL can make your sessions wait. Use a key and HTTPS unless only you can reach the server.

### Claude Code on the web

Cloud sessions start without any saved usage, so sharing helps there too. Set `FUMIKIRI_REMOTE_URL` in the [environment](https://code.claude.com/docs/en/cloud-environments), and allow the server's host in its network access. `FUMIKIRI_REMOTE_KEY` works the same way, but everyone who can edit the environment can read its variables.

An environment can also hold a key as a network secret, which is added to requests outside the session. **Whether that works for the requests of a plugin has not been verified.** To try it, save the key for the server's host as a network secret, leave out `FUMIKIRI_REMOTE_KEY`, and check what `/fumikiri` says.

## Limitations

- Windows support has not been tried on a real Windows machine yet. There it waits with PowerShell's `Start-Sleep` instead of the `sleep` command, and starts a PowerShell process for each check.
- It does not stop a response that is already streaming. With parallel work, usage can go slightly over the threshold.
- If the mod fails to load, nothing is held. It is running if you see its line at the bottom of the screen, which appears when the session starts: the usage other sessions on this machine have reported, or `No usage data yet`.
- It cannot stop an agent from working around it, for example by sending keys to the screen, editing the settings, the shared file or the usage on the server, or disabling the mod.
- It cannot watch model-specific weekly quotas, because mods do not receive them.

## Try it yourself

With a real login, check these in order.

1. Usage data arrives. The second command should print both the `5-hour` and the `weekly` usage.

   ```sh
   git clone https://github.com/ynny-github/fumikiri && cd fumikiri
   claude --plugin-dir claude-code -p "hello"
   claude --plugin-dir claude-code -p "/fumikiri"
   ```

2. It waits. Start `claude --plugin-dir claude-code`, type `/fumikiri threshold 1`, then ask for something. The line at the bottom says what it is waiting for. Type `/fumikiri mode stop` to stop the request, then `/fumikiri reset` and `continue` to go on.
3. It continues by itself after a real 5-hour reset, including when the Mac sleeps in the meantime.

## Development

```sh
claude plugin test claude-code
node --test claude-code/tests/schema.mjs   # needs Node.js 22.18 or later
npm test --prefix fumikiri-server          # the same
claude plugin validate claude-code         # the plugin
claude plugin validate .                   # the marketplace
```

To type-check, start Claude Code once with `claude --plugin-dir claude-code`, which writes the type declarations to `claude-code/.claude-plugin/types/`, then run `tsc --noEmit -p claude-code`.

## License

[MIT](LICENSE)
