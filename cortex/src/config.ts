import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CortexConfig, RouterMode } from "./types.js";

function parseRouterMode(raw: string | undefined): RouterMode {
  if (raw === "off" || raw === "local" || raw === "auto") return raw;
  return "auto";
}

export function resolveCortexConfig(overrides?: Partial<CortexConfig>): CortexConfig {
  const localAppData = process.env.LOCALAPPDATA ?? join(process.env.USERPROFILE ?? process.cwd(), ".local", "share");
  const homeDir = resolve(overrides?.homeDir ?? process.env.ASTRAL_CORTEX_HOME ?? join(localAppData, "Astral", "Cortex"));
  const ledgerDir = resolve(overrides?.ledgerDir ?? join(homeDir, "ledger"));
  const proofsDir = resolve(overrides?.proofsDir ?? join(homeDir, "proofs"));
  const dbPath = resolve(overrides?.dbPath ?? process.env.ASTRAL_CORTEX_DB ?? join(homeDir, "index", "cortex.sqlite"));
  const vaultDir = overrides?.vaultDir !== undefined
    ? (overrides.vaultDir ? resolve(overrides.vaultDir) : null)
    : (process.env.ASTRAL_CORTEX_VAULT ? resolve(process.env.ASTRAL_CORTEX_VAULT) : null);

  return {
    homeDir,
    ledgerDir,
    proofsDir,
    dbPath,
    vaultDir,
    keyRef: overrides?.keyRef ?? process.env.ASTRAL_CORTEX_KEY_REF ?? null,
    routerMode: overrides?.routerMode ?? parseRouterMode(process.env.ASTRAL_ROUTER_MODE),
    bridgeNode: overrides?.bridgeNode ?? process.env.ASTRAL_BRIDGE_NODE ?? null,
    memoriaUrl: overrides?.memoriaUrl ?? process.env.ASTRAL_MEMORIA_URL ?? null,
  };
}

export function ensureCortexDirs(cfg: CortexConfig): void {
  mkdirSync(cfg.homeDir, { recursive: true });
  mkdirSync(cfg.ledgerDir, { recursive: true });
  mkdirSync(cfg.proofsDir, { recursive: true });
  mkdirSync(resolve(cfg.dbPath, ".."), { recursive: true });
}
