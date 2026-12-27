# Security Policy

## Reporting a Vulnerability
Please report suspected security issues privately via **GitHub Security Advisories** on `invicta-ctrl/Astral-MCPs` rather than opening a public issue. Include reproduction steps, affected component (`router/`, `cortex/`, `contracts/`), and impact.

## Security Architecture & Boundaries
- **Public vs. Private Boundary:** `Astral-MCPs` is public and contains **zero** secrets, `.env` files, Cloudflare tunnel configs (`cloudflared*.yml`), tunnel UUIDs, or personal machine paths. Machine-specific workspace access (`astral-bridge`) lives in a separate **private** repository (`invicta-ctrl/Astral-Bridge`).
- **Zero-Trust Memory Controls (`cortex/`):**
  - Secrets (API keys, JWTs, PEM blocks, high-entropy tokens) are deterministically scrubbed before hitting disk.
  - Strict 3-way authorship partitioning (`self | ai | other`) ensures AI output never contaminates `self` partitions or `self`-scoped Living Folio sections.
  - Global fail-closed kill switches (`reading_off`, `writing_off`) immediately block all MCP reads/writes and short-circuit without fallback in `router/`.
  - Owner-only proposal approvals (`proposal_approve`, `proposal_reject`) are strictly forbidden in `contracts/mcp/tools.json` and run exclusively over local child-process `stdio` JSON-RPC (`cortex ipc`) with **zero open localhost TCP ports**.
- **CI Hardening:** All GitHub Actions are pinned to 40-character commit SHAs, run with minimal `contents: read` permissions and `persist-credentials: false`, and are continuously linted with `zizmor`.
