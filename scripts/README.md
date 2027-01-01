---
system_readme: true
zone: system
shelf: saved
mutation_policy: hitl-proposal
index: false
---
# MCP Operations Scripts
## For Humans
- Consolidated resident watchdog (`astral-watchdog.mjs`), anti-hang heartbeat guard, launchers, and `verify-mcps.ps1`.
- Never hardcode personal user paths, domains, or tokens into tracked scripts.

## For Astral System
- Owns the 15-min ingest/digest/sync-cloud loop, idle/WAL learner, `< 2 KB` shadow meta-loop, 60s heartbeat, and a 20s beat to Memoria (`sendBeat`) so Core notices within about a minute that the PC went off.
- Verify edits via `node --test scripts/astral-watchdog.test.mjs` and `verify-mcps.ps1`.
