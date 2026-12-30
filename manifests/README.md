---
system_readme: true
zone: system
shelf: saved
mutation_policy: hitl-proposal
index: false
---
# MCP Manifests
## For Humans
- Canonical MCP registry manifest (`mcp-registry.json`) cataloging Astral services, ports, and health probes.
- Never duplicate service source code or commit secrets/tunnel UUIDs in manifests.

## For Astral System
- Catalog-only control plane read by `verify-mcps.ps1` and Astral Router sync scripts.
- Keep entries synchronized with live service endpoints and contract versions.
