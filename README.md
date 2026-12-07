# claude-my-mods

Small mods for the [Claude Code](https://claude.com/claude-code) desktop app.

| Mod | What it does |
| --- | --- |
| **flow-map** | *Maptree*: a live galaxy map of what Claude is doing right now (files, shell, network, agents, skills, hooks) with the file tree underneath. Open it with `/maptree`, try the effects with `/maptree-demo`. |
| **usage-line** | A band above the prompt showing output speed (tok/s), context fill and plan usage (5-hour and weekly). Colors shift green, amber, red. Plays a chime when a long answer is done. |

## Install

```bash
claude plugin marketplace add tommykatDE/claude-my-mods
claude plugin install flow-map@tommykat-mods
claude plugin install usage-line@tommykat-mods
```

Restart the app afterwards so the mods load.

## Update

```bash
claude plugin marketplace update tommykat-mods
```

## Notes

- The mods only use the `claude-code` mod API: no network calls, no shell access.
- Read-only for everyone but the owner. Feel free to fork.
