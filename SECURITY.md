# Security Policy

## Reporting a Vulnerability
Please report suspected security issues privately via **GitHub Security Advisories** on `invicta-ctrl/Astral-MCPs` rather than opening a public issue.

## Security Architecture
- **Catalog-Only Public Surface:** `Astral-MCPs` stores only registry manifests and launch/verification scripts—zero secrets, `.env*` files, `cloudflared*.yml` files, tunnel UUIDs, or personal machine paths.
- **Public vs. Private Boundary:** `astral-bridge` lives separately in the private repository `invicta-ctrl/Astral-Bridge` and is referenced via `${ASTRAL_BRIDGE_DIR}` env overrides.
- **CI Hardening:** All GitHub Actions are pinned to 40-character commit SHAs, run with `contents: read` and `persist-credentials: false`, parse-check PowerShell scripts, and are linted with `zizmor`.
