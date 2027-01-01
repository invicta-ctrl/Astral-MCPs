#!/usr/bin/env node
// Zero-token Astral Telemetry Watchdog, Self-Heal Auto-Restarter & Memoria Core Telemetry Pusher.
// Plain Node.js (>=22), zero external deps, zero LLM calls, zero PII/local-paths/secrets in telemetry.
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ASTRAL_ROOT = resolve(process.env.ASTRAL_ROOT ?? resolve(__dirname, "..", ".."));
const DEFAULT_AI_SESSIONS = resolve(process.env.ASTRAL_AI_SESSIONS_DIR ?? join(ASTRAL_ROOT, "ai-sessions"));
const MAX_JSONL_BYTES = 1024 * 1024; // 1 MB
const MAX_SNAPSHOT_BYTES = 16 * 1024; // 16 KB Memoria Worker limit
const MAX_INCIDENTS = 20;
const MAX_BY_SOURCE_KEYS = 12;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RESTARTS_PER_HOUR = 5;
const RESTART_COOLDOWN_MS = 180 * 1000; // Allow slow warmups (e.g. REA bundle hashing + cloudflared) to finish
const AUDIT_INTERVAL_MS = 15 * 60 * 1000;
export const INGEST_INTERVAL_MS = 15 * 60 * 1000;
export const MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const HEARTBEAT_MAX_AGE_MS = 5 * 60 * 1000;
const WAL_THRESHOLD_BYTES = 32 * 1024 * 1024; // 32 MB
export const LEARNING_MAX_GAIN = 0.20;
export const HALF_LIFE_DAYS = 10;
export const EXPLORATION_RATE = 0.08;
export const SHADOW_DAYS = 7;
export const MAX_SELF_LEARNING_BYTES = 2048;
export const EMERGENCY_WAL_MB = 96;
export const EMERGENCY_WAL_BYTES = EMERGENCY_WAL_MB * 1024 * 1024;
export const EMERGENCY_WAL_GROWTH_KB_PER_MIN = 1024;
export const HIGH_CPU_PCT = 80;
export const LOW_BATTERY_PCT = 25;
const MAX_WAL_SAMPLES = 24;
const MAX_LATENCY_SAMPLES = 60;
const INGEST_STALE_MS = 45 * 60 * 1000;
const LOCK_STALE_MS = 5 * 60 * 1000;
const VALID_INCIDENT_SERVICES = new Set(["bridge", "router", "cortex", "ingest", "pc"]);
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const MAX_CHILD_OUTPUT_BYTES = 256 * 1024;

function parseEnvFile(filePath) {
  const out = {};
  if (!existsSync(filePath)) return out;
  try {
    for (const line of readFileSync(filePath, "utf8").split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (m && !line.trim().startsWith("#")) {
        out[m[1]] = m[2].replace(/^["']|["']$/g, "");
      }
    }
  } catch {
    // ignore
  }
  return out;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function acquireWatchdogLock(lockPath) {
  mkdirSync(dirname(lockPath), { recursive: true });
  if (existsSync(lockPath)) {
    try {
      const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
      if (typeof parsed?.pid === "number" && isPidAlive(parsed.pid)) {
        return false;
      }
      rmSync(lockPath, { force: true });
    } catch {
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs < LOCK_STALE_MS) return false;
        rmSync(lockPath, { force: true });
      } catch {
        return false;
      }
    }
  }
  try {
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }), { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

export function releaseWatchdogLock(lockPath) {
  try { rmSync(lockPath, { force: true }); } catch { /* ignore */ }
}

/** Atomically writes watchdog heartbeat JSON so the external guard can detect hangs without touching state. */
export function writeHeartbeat(heartbeatPath, info = {}) {
  const ts = typeof info.ts === "number" && Number.isFinite(info.ts) ? Math.floor(info.ts) : Date.now();
  const rssMb = typeof info.rss_mb === "number" && Number.isFinite(info.rss_mb)
    ? Math.round(info.rss_mb * 10) / 10
    : Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
  const payload = {
    pid: Number.isInteger(info.pid) && info.pid > 0 ? info.pid : process.pid,
    ts,
    iso: new Date(ts).toISOString(),
    rss_mb: rssMb,
    interval_sec: Number.isInteger(info.interval_sec) && info.interval_sec > 0 ? info.interval_sec : 60,
    last_ingest_ts: typeof info.last_ingest_ts === "number" && Number.isFinite(info.last_ingest_ts) ? Math.floor(info.last_ingest_ts) : null,
    last_maintain_ts: typeof info.last_maintain_ts === "number" && Number.isFinite(info.last_maintain_ts) ? Math.floor(info.last_maintain_ts) : null,
  };
  mkdirSync(dirname(heartbeatPath), { recursive: true });
  const tmp = `${heartbeatPath}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(payload) + "\n", "utf8");
  renameSync(tmp, heartbeatPath);
  return payload;
}

export function readHeartbeat(heartbeatPath) {
  if (!existsSync(heartbeatPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(heartbeatPath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function isHeartbeatFresh(hb, maxAgeMs = HEARTBEAT_MAX_AGE_MS, nowMs = Date.now()) {
  if (!hb || typeof hb !== "object") return false;
  if (!Number.isInteger(hb.pid) || hb.pid <= 0) return false;
  if (typeof hb.ts !== "number" || !Number.isFinite(hb.ts)) return false;
  const ageMs = nowMs - hb.ts;
  return ageMs >= -60_000 && ageMs <= maxAgeMs;
}

/** Runs a child process asynchronously with bounded output and timeout (zero PowerShell cold-spawns). */
function runProcessBounded(cmd, args, { timeoutMs = 60_000, cwd = undefined, maxBytes = MAX_CHILD_OUTPUT_BYTES } = {}) {
  return new Promise((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let killTimer = null;
    const finish = (code, err = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolvePromise({ ok: code === 0 && !timedOut && !err, exit_code: code ?? (timedOut ? 124 : 1), timed_out: timedOut, stdout, stderr, error: err ? String(err.message ?? err) : null });
    };
    let child;
    try {
      child = spawn(cmd, args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      finish(1, err);
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* ignore */ }
      killTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        finish(124, new Error(`timeout after ${timeoutMs}ms`));
      }, 2000);
      killTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk) => {
      if (stdout.length < maxBytes) stdout += chunk.toString("utf8").slice(0, maxBytes - stdout.length);
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < maxBytes) stderr += chunk.toString("utf8").slice(0, maxBytes - stderr.length);
    });
    child.on("error", (err) => finish(1, err));
    child.on("close", (code) => finish(code));
  });
}

async function runCortexJsonAsync(cmdArgs, timeoutMs = 60_000) {
  const cli = join(ASTRAL_ROOT, "cortex", "dist", "src", "cli.js");
  if (!existsSync(cli)) return null;
  const res = await runProcessBounded(process.execPath, [cli, ...cmdArgs], { timeoutMs });
  if (!res.stdout) return null;
  try {
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}

/** Runs the consolidated 15-min ingest-watch + digest + fail-safe cloud sync cycle directly from Node. */
export async function defaultRunIngestCycle({ astralRoot = ASTRAL_ROOT, runner = runProcessBounded } = {}) {
  const startedMs = Date.now();
  const cortexCli = join(astralRoot, "cortex", "dist", "src", "cli.js");
  const routerSync = join(astralRoot, "router", "scripts", "sync-cloud.ts");
  const bunBin = process.env.BUN_BIN || (process.platform === "win32" ? "bun.exe" : "bun");
  const steps = {};

  if (!existsSync(cortexCli)) {
    return { ok: false, exit_code: 1, duration_ms: Date.now() - startedMs, last_run_ms: Date.now(), last_run_at: new Date().toISOString(), steps, error: "Cortex CLI missing" };
  }

  const ingestRes = await runner(process.execPath, [cortexCli, "ingest-watch", "--source", "all", "--once"], { timeoutMs: 180_000 });
  let ingestParsed = null;
  if (ingestRes.stdout) {
    try { ingestParsed = JSON.parse(ingestRes.stdout); } catch { /* ignore non-JSON stdout */ }
  }
  if (ingestParsed?.lock_busy === true) {
    steps.ingest_watch = "lock_busy";
    return {
      ok: true,
      exit_code: 0,
      duration_ms: Date.now() - startedMs,
      last_run_ms: Date.now(),
      last_run_at: new Date().toISOString(),
      steps,
      error: null,
    };
  }
  steps.ingest_watch = ingestRes.exit_code;
  if (!ingestRes.ok) {
    return {
      ok: false,
      exit_code: ingestRes.exit_code,
      duration_ms: Date.now() - startedMs,
      last_run_ms: Date.now(),
      last_run_at: new Date().toISOString(),
      steps,
      error: sanitizeMessage(ingestRes.error || ingestRes.stderr || `ingest-watch exit ${ingestRes.exit_code}`, 160),
    };
  }

  const digestRes = await runner(process.execPath, [cortexCli, "digest"], { timeoutMs: 60_000 });
  steps.digest = digestRes.exit_code;
  if (!digestRes.ok) {
    return {
      ok: false,
      exit_code: digestRes.exit_code,
      duration_ms: Date.now() - startedMs,
      last_run_ms: Date.now(),
      last_run_at: new Date().toISOString(),
      steps,
      error: sanitizeMessage(digestRes.error || digestRes.stderr || `digest exit ${digestRes.exit_code}`, 160),
    };
  }

  // Fail-safe cloud syncs: network hiccups never turn healthy local ingest red
  const cortexSyncRes = await runner(process.execPath, [cortexCli, "sync-cloud"], { timeoutMs: 60_000 });
  steps.cortex_sync = cortexSyncRes.exit_code;

  if (existsSync(routerSync)) {
    const routerSyncRes = await runner(bunBin, [routerSync], { timeoutMs: 60_000 });
    steps.router_sync = routerSyncRes.exit_code;
  }

  return {
    ok: true,
    exit_code: 0,
    duration_ms: Date.now() - startedMs,
    last_run_ms: Date.now(),
    last_run_at: new Date().toISOString(),
    steps,
    error: null,
  };
}

/** Recovers a lock file left behind by a dead PID (JSON `{pid}` or plain PID) or older than LOCK_STALE_MS. */
export function recoverStaleLock(lockPath, nowMs = Date.now()) {
  if (!existsSync(lockPath)) return false;
  try {
    const raw = readFileSync(lockPath, "utf8").trim();
    let pid = null;
    if (/^\d+$/.test(raw)) {
      pid = Number(raw);
    } else if (raw.startsWith("{")) {
      const parsed = JSON.parse(raw);
      if (typeof parsed?.pid === "number") pid = parsed.pid;
    }
    if (pid !== null) {
      if (isPidAlive(pid)) return false;
      rmSync(lockPath, { force: true });
      return true;
    }
    const st = statSync(lockPath);
    if (nowMs - st.mtimeMs >= LOCK_STALE_MS) {
      rmSync(lockPath, { force: true });
      return true;
    }
  } catch {
    // ignore transient lock contention
  }
  return false;
}

function percentile(samples, p) {
  if (!Array.isArray(samples) || samples.length === 0) return null;
  const sorted = [...samples].filter((n) => typeof n === "number" && Number.isFinite(n)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

async function defaultCountBusUnread(aiSessionsDir) {
  const busDb = join(aiSessionsDir, "bus", "bus.sqlite");
  if (!existsSync(busDb)) return 0;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(busDb, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 250;");
      const row = db.prepare("SELECT COUNT(*) AS c FROM bus_messages WHERE status = 'open' AND (expires_at IS NULL OR expires_at > ?)").get(new Date().toISOString());
      return Number(row?.c ?? 0);
    } finally {
      db.close();
    }
  } catch {
    return 0;
  }
}

async function defaultHttpProbe(url, expectedName) {
  const started = performance.now();
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(8000) });
    const latency = Math.round(performance.now() - started);
    if (!resp.ok) {
      return { up: false, status_code: resp.status, latency_ms: latency, reason: `HTTP ${resp.status}` };
    }
    const data = await resp.json().catch(() => null);
    if (expectedName) {
      if (data?.name !== expectedName) {
        return { up: false, status_code: resp.status, latency_ms: latency, reason: "Unexpected service identity" };
      }
    }
    return { up: true, status_code: resp.status, latency_ms: latency, body: data };
  } catch {
    return { up: false, status_code: 0, latency_ms: Math.round(performance.now() - started), reason: "Unreachable" };
  }
}

function defaultRunCortex(cmdArgs) {
  const cli = join(ASTRAL_ROOT, "cortex", "dist", "src", "cli.js");
  if (!existsSync(cli)) return null;
  const res = spawnSync(process.execPath, [cli, ...cmdArgs], { encoding: "utf8", timeout: 30_000, windowsHide: true });
  try {
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}

function defaultInspectTask(taskName) {
  const ps = `$t = Get-ScheduledTask -TaskName '${taskName}' -ErrorAction SilentlyContinue; if (-not $t) { '{}' } else { $i = Get-ScheduledTaskInfo -TaskName '${taskName}'; [PSCustomObject]@{ state = [string]$t.State; last_result = [int64]$i.LastTaskResult; last_run = if ($i.LastRunTime -and $i.LastRunTime.Year -gt 2000) { $i.LastRunTime.ToUniversalTime().ToString('o') } else { $null } } | ConvertTo-Json -Compress }`;
  const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
    encoding: "utf8",
    timeout: 8000,
    windowsHide: true,
  });
  try {
    return JSON.parse((res.stdout || "{}").trim());
  } catch {
    return {};
  }
}

function defaultRestartTask(taskName) {
  let cleanup = "";
  if (taskName === "Astral Bridge" || taskName === "Astral Router") {
    const sub = taskName === "Astral Bridge" ? "bridge" : "router";
    const rootEsc = join(ASTRAL_ROOT, sub).replace(/'/g, "''");
    cleanup = `
      Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='pwsh.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*${rootEsc}*start-remote.ps1*' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue };
      Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like '*${rootEsc}*cloudflared-*.yml*' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue };
      Get-CimInstance Win32_Process -Filter "Name='bun.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like '*${rootEsc}*server.ts*--http*' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue };
    `;
  }
  const ps = `Stop-ScheduledTask -TaskName '${taskName}' -ErrorAction SilentlyContinue; ${cleanup} Start-Sleep -Seconds 1; Start-ScheduledTask -TaskName '${taskName}'`;
  spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
}

function defaultSendToast(title, body) {
  if (process.platform !== "win32") return;
  const safeTitle = String(title).replace(/['"<>&]/g, " ").slice(0, 80);
  const safeBody = String(body).replace(/['"<>&]/g, " ").slice(0, 200);
  const ps = `
    try {
      [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
      $xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
      $nodes = $xml.GetElementsByTagName('text')
      $nodes.Item(0).AppendChild($xml.CreateTextNode('${safeTitle}')) | Out-Null
      $nodes.Item(1).AppendChild($xml.CreateTextNode('${safeBody}')) | Out-Null
      $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
      [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Astral Telemetry Watchdog').Show($toast)
    } catch {}
  `;
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
}

async function defaultPostJson(url, body, headers = {}) {
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

/** How often Memoria hears that this PC is on, between the full passes. */
export const BEAT_SEC = 20;
/** A snapshot older than this may no longer be true (a hung pass, or a PC just back from sleep), so it is not repeated. */
export const BEAT_MAX_AGE_MS = 5 * 60 * 1000;

/** Sends a snapshot to Memoria. `beatSec` tells Memoria how soon to expect the next one; without it Memoria waits 3 minutes. */
async function pushToMemoria(envCfg, postJson, snapshot, beatSec) {
  const memoriaUrl = (envCfg.MEMORIA_WORKER_URL || process.env.MEMORIA_WORKER_URL || "").replace(/\/+$/, "");
  const telemetryToken = envCfg.ASTRAL_TELEMETRY_TOKEN || process.env.ASTRAL_TELEMETRY_TOKEN || "";
  if (!memoriaUrl || !telemetryToken) return false;
  return postJson(`${memoriaUrl}/api/desktop/telemetry`, snapshot, {
    "X-Telemetry-Token": telemetryToken,
    ...(beatSec ? { "X-Telemetry-Every": String(beatSec) } : {}),
  });
}

/** Repeats the last snapshot, so that Memoria notices within a minute when this PC goes off. Never throws. */
export async function sendBeat({ stateDir, envCfg, postJson = defaultPostJson, nowMs = Date.now() }) {
  try {
    const snapshot = JSON.parse(readFileSync(join(stateDir, "telemetry-latest.json"), "utf8"));
    const ageMs = nowMs - Date.parse(snapshot.reported_at);
    if (!(ageMs >= -60_000 && ageMs <= BEAT_MAX_AGE_MS)) return false;
    return await pushToMemoria(envCfg ?? parseEnvFile(join(stateDir, "watchdog.env")), postJson, snapshot, BEAT_SEC);
  } catch {
    return false;
  }
}

function pruneWindow(timestamps, nowMs, windowMs) {
  return (timestamps ?? []).filter((t) => typeof t === "number" && nowMs - t >= 0 && nowMs - t < windowMs);
}

function toIsoOrNull(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function toCount(value) {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.min(1e12, Math.floor(n)) : 0;
}

/** Strips paths, backslashes, emails, keys/tokens, and control chars/newlines for Memoria plain-text validation. */
export function sanitizeMessage(msg, maxLen = 200) {
  const uuids = [];
  const cleaned = String(msg ?? "")
    .replace(UUID_RE, (m) => `@@UUID${uuids.push(m) - 1}@@`)
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/[A-Za-z]:[\\/][^\s"']*/g, "path-redacted")
    .replace(/\\\\[^\s"']+/g, "path-redacted")
    .replace(/%[A-Za-z_()0-9]+%/g, "path-redacted")
    .replace(/\bfile:[^\s"']*/gi, "path-redacted")
    .replace(/\$HOME\b/gi, "path-redacted")
    .replace(/(^|[\s"'`(=,;[{<|>])(\/+|~\/)[^\s"']*/g, "$1path-redacted")
    .replace(/[\w.-]*:\/(?!\/)[^\s"']*/g, "path-redacted")
    .replace(/[\w.-]+\/[\w.-]+\/[\w.-]+\/[^\s"']*/g, "path-redacted")
    .replace(/\\/g, " ")
    .replace(/[?&](?:token|key|secret|password|auth|sig)=[^\s&"']*/gi, "")
    .replace(/\/\/[^\s/]*@/g, "//")
    .replace(/[\w.+%-]+@[a-z0-9.-]+(?:\.[a-z]{2,}|\[[^\]]*\])/gi, "email-redacted")
    .replace(/[\w.+%-]@[a-z0-9[]/gi, "email-redacted")
    .replace(/\b(?:sk|rk|pk|re)[-_][\w-]{8,}\b|\b(?:gh[pousr]|github_pat|xox[abprs])[-_][\w-]{8,}\b|\bAKIA[0-9A-Z]{8,}\b|\bAIza[\w-]{20,}\b|\beyJ[\w-]{10,}\b|\bbearer\s+\S{8,}|\b(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi, "redacted")
    .replace(/(?=[a-z]*\d)(?=\d*[a-z])[a-z0-9]{24,}|[a-z0-9]{40,}|(?=[\w+=-]*[a-z])(?=[\w+=-]*[A-Z])(?=[\w+=-]*\d)[\w+=-]{32,}/gi, "redacted")
    .replace(/@@UUID(\d+)@@/g, (_, idx) => uuids[Number(idx)] ?? "id")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, maxLen).trim();
}

const OPAQUE_SOURCE_KEY_RE = /(?=[a-z]*\d)(?=\d*[a-z])[a-z0-9]{24,}/;

function normalizeBySource(rawBySource) {
  if (!rawBySource || typeof rawBySource !== "object" || Array.isArray(rawBySource)) return {};
  const merged = new Map();
  for (const [rawKey, rawVal] of Object.entries(rawBySource)) {
    const key = String(rawKey).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
    if (!key || OPAQUE_SOURCE_KEY_RE.test(key)) continue;
    merged.set(key, Math.min(1e12, (merged.get(key) ?? 0) + toCount(rawVal)));
  }
  const top = [...merged.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_BY_SOURCE_KEYS);
  return Object.fromEntries(top);
}

function normalizeIncident(raw, fallbackIso) {
  const service = VALID_INCIDENT_SERVICES.has(raw?.service) ? raw.service : "pc";
  const severity = raw?.severity === "critical" ? "critical" : "warning";
  const state = raw?.state === "recovered" || raw?.severity === "info" ? "recovered" : "open";
  const started_at = toIsoOrNull(raw?.started_at ?? raw?.at) ?? fallbackIso;
  const resolved_at = state === "recovered" ? (toIsoOrNull(raw?.resolved_at ?? raw?.at) ?? fallbackIso) : null;
  const id = sanitizeMessage(raw?.id, 64) || randomUUID();
  const message = sanitizeMessage(raw?.message, 200) || "event";
  return { id, service, severity, state, message, started_at, resolved_at };
}

function enforceSnapshotSize(snapshot) {
  while (Buffer.byteLength(JSON.stringify(snapshot), "utf8") > MAX_SNAPSHOT_BYTES) {
    const recIdx = snapshot.incidents.findLastIndex((i) => i.state === "recovered");
    if (recIdx >= 0) {
      snapshot.incidents.splice(recIdx, 1);
    } else if (snapshot.incidents.length > 0) {
      snapshot.incidents.pop();
    } else if (snapshot.services.bridge.detail || snapshot.services.router.detail) {
      delete snapshot.services.bridge.detail;
      delete snapshot.services.router.detail;
    } else {
      break;
    }
  }
}

export function loadWatchdogState(stateFile) {
  const empty = {
    services: {
      bridge: { status: "unknown", consecutive_fails: 0, restarts: [], last_ok_at: null },
      router: { status: "unknown", consecutive_fails: 0, restarts: [], last_ok_at: null },
    },
    accuracy_ok: true,
    last_audit_ms: 0,
    last_audit: null,
    last_verified_at: null,
    incidents: [],
  };
  if (!existsSync(stateFile)) return empty;
  try {
    return JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    return empty;
  }
}

export function saveWatchdogState(stateFile, state) {
  mkdirSync(dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
  renameSync(tmp, stateFile);
}

/** Clamps adaptive learning gain strictly to [-LEARNING_MAX_GAIN, +LEARNING_MAX_GAIN]. */
export function clampGain(gain) {
  if (typeof gain !== "number" || !Number.isFinite(gain)) return 0;
  return Math.max(-LEARNING_MAX_GAIN, Math.min(LEARNING_MAX_GAIN, Math.round(gain * 10000) / 10000));
}

/** Neutral exponential half-life decay toward 0.0 (half-life clamped to [7, 14] days, default 10). */
export function decayGain(gain, elapsedMs, halfLifeDays = HALF_LIFE_DAYS) {
  if (typeof gain !== "number" || !Number.isFinite(gain) || typeof elapsedMs !== "number" || !Number.isFinite(elapsedMs) || elapsedMs <= 0) {
    return clampGain(gain);
  }
  const safeHalfLife = typeof halfLifeDays === "number" && Number.isFinite(halfLifeDays)
    ? Math.max(7, Math.min(14, halfLifeDays))
    : HALF_LIFE_DAYS;
  const factor = Math.pow(0.5, elapsedMs / (safeHalfLife * DAY_MS));
  return clampGain(gain * factor);
}

let prevCpuTotals = null;

function readCpuSnapshot() {
  const list = cpus();
  let idle = 0;
  let total = 0;
  for (const c of list) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

/** Lightweight non-blocking CPU delta probe; defaults safely to AC power on desktops without WMI spawns. */
export function defaultGetSystemLoad() {
  try {
    const cur = readCpuSnapshot();
    let cpuPct = 0;
    if (prevCpuTotals && cur.total > prevCpuTotals.total) {
      const dTotal = cur.total - prevCpuTotals.total;
      const dIdle = Math.max(0, cur.idle - prevCpuTotals.idle);
      cpuPct = Math.round((1 - dIdle / dTotal) * 100);
    }
    prevCpuTotals = cur;
    return { cpuPct: Math.max(0, Math.min(100, cpuPct)), onAc: true, batteryPct: 100 };
  } catch {
    return { cpuPct: 0, onAc: true, batteryPct: 100 };
  }
}

function normalizeHourlySlots(raw) {
  const slots = Array.from({ length: 24 }, () => [0, 0]);
  if (!Array.isArray(raw)) return slots;
  for (let h = 0; h < 24; h++) {
    const entry = raw[h];
    if (Array.isArray(entry) && entry.length >= 2) {
      const avg = Number(entry[0]);
      const n = Number(entry[1]);
      if (Number.isFinite(avg) && Number.isFinite(n) && n > 0) {
        slots[h] = [Math.max(0, Math.min(100, Math.round(avg * 10) / 10)), Math.min(24, Math.floor(n))];
      }
    }
  }
  return slots;
}

function normalizeWalSamples(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (Array.isArray(entry) && entry.length >= 2) {
      const ts = Number(entry[0]);
      const bytes = Number(entry[1]);
      if (Number.isFinite(ts) && ts > 0 && Number.isFinite(bytes) && bytes >= 0) {
        out.push([Math.floor(ts), Math.floor(bytes)]);
      }
    }
  }
  return out.slice(-MAX_WAL_SAMPLES);
}

/**
 * Bounded Idle-Window & WAL-Growth Learner.
 * Persists a compact 24-hour UTC CPU histogram and rolling WAL samples inside watchdog-state.json.
 */
export class IdleWalLearner {
  constructor(saved = null) {
    const src = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
    this.hourly = normalizeHourlySlots(src.hourly);
    this.walSamples = normalizeWalSamples(src.wal_samples);
    this.adaptiveGain = clampGain(src.adaptive_gain ?? 0);
    this.lastGainTs = typeof src.last_gain_ts === "number" && Number.isFinite(src.last_gain_ts) && src.last_gain_ts > 0
      ? Math.floor(src.last_gain_ts)
      : 0;
    this.deferredCount = toCount(src.deferred_count);
    this.lastDecision = src.last_decision && typeof src.last_decision === "object" ? src.last_decision : null;
  }

  decay(ts = Date.now()) {
    if (this.lastGainTs > 0 && ts > this.lastGainTs) {
      this.adaptiveGain = decayGain(this.adaptiveGain, ts - this.lastGainTs);
      this.lastGainTs = Math.floor(ts);
    } else if (this.lastGainTs === 0 && Number.isFinite(ts) && ts > 0) {
      this.lastGainTs = Math.floor(ts);
    }
    return this.adaptiveGain;
  }

  recordSample({ ts = Date.now(), cpuPct = 0, walBytes = 0, onAc = true, batteryPct = 100, failed = false } = {}) {
    const safeTs = Math.floor(Number.isFinite(ts) ? ts : Date.now());
    this.decay(safeTs);

    const safeCpu = Math.max(0, Math.min(100, Number.isFinite(cpuPct) ? cpuPct : 0));
    const hour = new Date(safeTs).getUTCHours();
    const [prevAvg, prevN] = this.hourly[hour];
    const weight = Math.min(24, prevN + 1);
    const nextAvg = Math.round((((prevAvg * (weight - 1)) + safeCpu) / weight) * 10) / 10;
    this.hourly[hour] = [nextAvg, weight];

    const safeWal = Number.isFinite(walBytes) && walBytes >= 0 ? Math.floor(walBytes) : 0;
    const prevSample = this.walSamples[this.walSamples.length - 1];
    if (!prevSample || safeTs > prevSample[0] || safeWal !== prevSample[1]) {
      this.walSamples.push([safeTs, safeWal]);
      if (this.walSamples.length > MAX_WAL_SAMPLES) {
        this.walSamples = this.walSamples.slice(-MAX_WAL_SAMPLES);
      }
    }

    const highLoad = safeCpu >= HIGH_CPU_PCT || (!onAc && batteryPct <= LOW_BATTERY_PCT) || Boolean(failed);
    if (highLoad) {
      this.adaptiveGain = clampGain(this.adaptiveGain + 0.025);
    } else if (safeCpu < 35 && onAc) {
      this.adaptiveGain = clampGain(this.adaptiveGain - 0.01);
    }
    this.lastGainTs = safeTs;
  }

  computeWalGrowthKbPerMin() {
    if (this.walSamples.length < 2) return 0;
    const latest = this.walSamples[this.walSamples.length - 1];
    let earliest = latest;
    for (let i = this.walSamples.length - 2; i >= 0; i--) {
      const s = this.walSamples[i];
      if (s[1] > latest[1]) break; // stop at prior checkpoint reset
      earliest = s;
    }
    const dtMin = (latest[0] - earliest[0]) / 60_000;
    if (dtMin <= 0) return 0;
    const dKb = Math.max(0, (latest[1] - earliest[1]) / 1024);
    return Math.round((dKb / dtMin) * 10) / 10;
  }

  classifyHour(hour) {
    const h = ((Math.floor(hour) % 24) + 24) % 24;
    const [avg, n] = this.hourly[h];
    if (n < 2) return "quiet";
    if (avg >= 60) return "busy";
    const observed = this.hourly.filter(([, count]) => count > 0);
    if (observed.length >= 4) {
      const mean = observed.reduce((sum, [a]) => sum + a, 0) / observed.length;
      if (avg >= Math.max(35, mean * 1.25)) return "busy";
    }
    return "quiet";
  }

  getQuietHours() {
    const out = [];
    for (let h = 0; h < 24; h++) {
      if (this.hourly[h][1] > 0 && this.classifyHour(h) === "quiet") {
        out.push(h);
      }
    }
    return out;
  }

  effectiveWalThresholdBytes(baseBytes = WAL_THRESHOLD_BYTES) {
    return Math.round(baseBytes * (1 + clampGain(this.adaptiveGain)));
  }

  shouldDeferMaintenance({
    ts = Date.now(),
    cpuPct = 0,
    onAc = true,
    batteryPct = 100,
    walBytes = 0,
    walGrowthKbPerMin = null,
    rng = Math.random,
  } = {}) {
    const safeTs = Math.floor(Number.isFinite(ts) ? ts : Date.now());
    const effectiveGain = this.lastGainTs > 0 && safeTs > this.lastGainTs
      ? decayGain(this.adaptiveGain, safeTs - this.lastGainTs)
      : clampGain(this.adaptiveGain);
    const growth = typeof walGrowthKbPerMin === "number" && Number.isFinite(walGrowthKbPerMin)
      ? Math.max(0, Math.round(walGrowthKbPerMin * 10) / 10)
      : this.computeWalGrowthKbPerMin();
    const safeWal = Number.isFinite(walBytes) && walBytes >= 0 ? walBytes : 0;
    const walMb = Math.round((safeWal / (1024 * 1024)) * 100) / 100;
    const hour = new Date(safeTs).getUTCHours();
    const hourClass = this.classifyHour(hour);

    const base = {
      hour,
      hour_class: hourClass,
      wal_mb: walMb,
      wal_growth_kb_min: growth,
      cpu_pct: Math.max(0, Math.min(100, Math.round(cpuPct))),
      on_ac: Boolean(onAc),
      battery_pct: Math.max(0, Math.min(100, Math.round(batteryPct))),
      adaptive_gain: effectiveGain,
    };

    // Hard safety ceiling always runs immediately (never defers).
    if (safeWal >= EMERGENCY_WAL_BYTES || growth >= EMERGENCY_WAL_GROWTH_KB_PER_MIN) {
      this.lastDecision = { defer: false, reason: "emergency_wal_ceiling", exploration: false, ...base };
      return this.lastDecision;
    }

    const highCpu = cpuPct >= HIGH_CPU_PCT;
    const lowBattery = !onAc && batteryPct <= LOW_BATTERY_PCT;
    const busyHour = hourClass === "busy";
    if (highCpu || lowBattery || busyHour) {
      const deferredReason = highCpu ? "high_cpu" : lowBattery ? "low_battery" : "busy_hour";
      const roll = typeof rng === "function" ? rng() : Math.random();
      if (roll < EXPLORATION_RATE) {
        this.lastDecision = { defer: false, reason: "exploration_probe", deferred_reason: deferredReason, exploration: true, ...base };
        return this.lastDecision;
      }
      this.deferredCount += 1;
      this.lastDecision = { defer: true, reason: deferredReason, exploration: false, ...base };
      return this.lastDecision;
    }

    this.lastDecision = { defer: false, reason: "ok", exploration: false, ...base };
    return this.lastDecision;
  }

  summary() {
    return {
      quiet_hours: this.getQuietHours(),
      wal_growth_kb_min: this.computeWalGrowthKbPerMin(),
      adaptive_gain: clampGain(this.adaptiveGain),
      deferred_count: this.deferredCount,
    };
  }

  toJSON() {
    return {
      hourly: this.hourly,
      wal_samples: this.walSamples,
      adaptive_gain: clampGain(this.adaptiveGain),
      last_gain_ts: this.lastGainTs,
      deferred_count: this.deferredCount,
      last_decision: this.lastDecision,
    };
  }
}

const BREAKER_TARGET_FIELDS = ["state", "consecutiveFailures", "p95LatencyMs", "adaptiveGain", "earlyWarning"];
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function sanitizeBreakerPrimitive(v) {
  if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) return v;
  if (typeof v === "string") return sanitizeMessage(v, 48);
  if (v === null) return null;
  return undefined;
}

function sanitizeBreaker(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  for (const [k, v] of Object.entries(raw).slice(0, 8)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const targetKey = String(k).toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 24);
      if (!targetKey || FORBIDDEN_KEYS.has(targetKey)) continue;
      const targetOut = {};
      for (const field of BREAKER_TARGET_FIELDS) {
        if (!Object.hasOwn(v, field)) continue;
        const cleanVal = sanitizeBreakerPrimitive(v[field]);
        if (cleanVal !== undefined) targetOut[field] = cleanVal;
      }
      if (Object.keys(targetOut).length > 0) out[targetKey] = targetOut;
      continue;
    }
    const key = String(k).replace(/[^A-Za-z0-9_]/g, "").slice(0, 24);
    if (!key || FORBIDDEN_KEYS.has(key)) continue;
    const cleanVal = sanitizeBreakerPrimitive(v);
    if (cleanVal !== undefined) out[key] = cleanVal;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Atomically updates self-learning-state.json (< 2 KB strict budget), preserving other layer
 * summaries and defaulting strictly to a 7-day shadow-log window with auto_apply: false.
 */
export function updateSelfLearningState(statePath, {
  nowMs = Date.now(),
  watchdog = {},
  breaker = null,
  layers = null,
} = {}) {
  const nowIso = new Date(nowMs).toISOString();
  let existing = null;
  if (existsSync(statePath)) {
    try {
      const parsed = JSON.parse(readFileSync(statePath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed;
      }
    } catch {
      existing = null;
    }
  }

  const shadowStartedAt = toIsoOrNull(existing?.shadow_started_at) ?? nowIso;
  const shadowUntil = toIsoOrNull(existing?.shadow_until)
    ?? new Date(Date.parse(shadowStartedAt) + SHADOW_DAYS * DAY_MS).toISOString();

  const mergedLayers = {};
  if (existing?.layers && typeof existing.layers === "object" && !Array.isArray(existing.layers)) {
    for (const [k, v] of Object.entries(existing.layers)) {
      if (k !== "watchdog" && v !== undefined && v !== null) mergedLayers[k] = v;
    }
  }
  if (layers && typeof layers === "object" && !Array.isArray(layers)) {
    for (const [k, v] of Object.entries(layers)) {
      if (k !== "watchdog" && v !== undefined && v !== null) mergedLayers[k] = v;
    }
  }

  mergedLayers.watchdog = {
    quiet_hours: Array.isArray(watchdog.quiet_hours)
      ? watchdog.quiet_hours.filter((h) => Number.isInteger(h) && h >= 0 && h <= 23).slice(0, 24)
      : [],
    wal_growth_kb_min: typeof watchdog.wal_growth_kb_min === "number" && Number.isFinite(watchdog.wal_growth_kb_min)
      ? Math.max(0, Math.round(watchdog.wal_growth_kb_min * 10) / 10)
      : 0,
    adaptive_gain: clampGain(watchdog.adaptive_gain ?? 0),
    deferred_count: toCount(watchdog.deferred_count),
  };

  const cleanBreaker = sanitizeBreaker(breaker);
  if (cleanBreaker) {
    const prevBridge = mergedLayers.bridge && typeof mergedLayers.bridge === "object" && !Array.isArray(mergedLayers.bridge)
      ? mergedLayers.bridge
      : {};
    mergedLayers.bridge = { ...prevBridge, breaker: cleanBreaker };
  }

  const verified = existing?.verified_by_eval_golden === true;
  const doc = {
    schema_version: "1.0.0",
    updated_at: nowIso,
    mode: existing?.mode === "active" && verified ? "active" : "shadow-log",
    auto_apply: existing?.auto_apply === true && verified,
    shadow_started_at: shadowStartedAt,
    shadow_until: shadowUntil,
    verified_by_eval_golden: verified,
    bounds: {
      max_gain: LEARNING_MAX_GAIN,
      half_life_days: HALF_LIFE_DAYS,
      exploration_rate: EXPLORATION_RATE,
    },
    layers: mergedLayers,
  };

  let serialized = JSON.stringify(doc, null, 2) + "\n";
  if (Buffer.byteLength(serialized, "utf8") >= MAX_SELF_LEARNING_BYTES) {
    serialized = JSON.stringify(doc) + "\n";
  }
  if (Buffer.byteLength(serialized, "utf8") >= MAX_SELF_LEARNING_BYTES) {
    for (const k of Object.keys(doc.layers)) {
      if (k === "watchdog") continue;
      if (Buffer.byteLength(serialized, "utf8") < MAX_SELF_LEARNING_BYTES) break;
      delete doc.layers[k];
      serialized = JSON.stringify(doc) + "\n";
    }
  }
  if (Buffer.byteLength(serialized, "utf8") >= MAX_SELF_LEARNING_BYTES) {
    doc.layers.watchdog.quiet_hours = doc.layers.watchdog.quiet_hours.slice(0, 6);
    serialized = JSON.stringify(doc) + "\n";
  }

  mkdirSync(dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp-${process.pid}`;
  writeFileSync(tmp, serialized, "utf8");
  renameSync(tmp, statePath);
  return doc;
}

function appendRotatedJsonl(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true });
  if (existsSync(filePath) && statSync(filePath).size >= MAX_JSONL_BYTES) {
    const rot = `${filePath}.1`;
    rmSync(rot, { force: true });
    renameSync(filePath, rot);
  }
  appendFileSync(filePath, JSON.stringify(obj) + "\n", "utf8");
}

export async function runWatchdogPass(opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const stateDir = opts.stateDir ?? join(DEFAULT_AI_SESSIONS, "state");
  const aiSessionsDir = opts.aiSessionsDir ?? resolve(stateDir, "..");
  const stateFile = join(stateDir, "watchdog-state.json");
  const latestFile = join(stateDir, "telemetry-latest.json");
  const localDiagFile = join(stateDir, "telemetry-local.json");
  const jsonlFile = join(stateDir, "telemetry.jsonl");
  const selfLearningFile = opts.selfLearningPath ?? join(stateDir, "self-learning-state.json");
  const envCfg = opts.envCfg ?? parseEnvFile(join(stateDir, "watchdog.env"));

  const bridgeEnv = opts.bridgeEnv ?? parseEnvFile(join(ASTRAL_ROOT, "bridge", ".env"));
  const routerEnv = opts.routerEnv ?? parseEnvFile(join(ASTRAL_ROOT, "router", ".env"));

  const httpProbe = opts.httpProbe ?? defaultHttpProbe;
  const runCortex = opts.runCortex ?? defaultRunCortex;
  const inspectTask = opts.inspectTask ?? defaultInspectTask;
  const restartTask = opts.restartTask ?? defaultRestartTask;
  const sendToast = opts.sendToast ?? defaultSendToast;
  const postJson = opts.postJson ?? defaultPostJson;
  const countBusUnread = opts.countBusUnread ?? (() => defaultCountBusUnread(aiSessionsDir));
  const getSystemLoad = opts.getSystemLoad ?? defaultGetSystemLoad;
  const rng = opts.rng ?? Math.random;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  const state = loadWatchdogState(stateFile);
  const learner = new IdleWalLearner(state.learner);
  const transitions = [];

  const recordIncident = (service, severity, message, incState = "open") => {
    const inc = normalizeIncident({
      id: randomUUID(),
      service,
      severity: severity === "critical" ? "critical" : "warning",
      state: incState,
      message,
      started_at: nowIso,
      resolved_at: incState === "recovered" ? nowIso : null,
    }, nowIso);
    state.incidents = [inc, ...(state.incidents ?? []).map((raw) => normalizeIncident(raw, nowIso))].slice(0, MAX_INCIDENTS);
  };

  const resolveServiceIncidents = (service) => {
    let resolvedAny = false;
    state.incidents = (state.incidents ?? []).map((raw) => {
      const inc = normalizeIncident(raw, nowIso);
      if (inc.service === service && inc.state === "open") {
        resolvedAny = true;
        return { ...inc, state: "recovered", resolved_at: nowIso };
      }
      return inc;
    });
    return resolvedAny;
  };

  async function checkHttpService(key, taskName, localUrl, expectedName, publicHost) {
    const svcState = state.services[key] ?? { status: "unknown", consecutive_fails: 0, restarts: [], last_ok_at: null };
    svcState.restarts = pruneWindow(svcState.restarts, nowMs, DAY_MS);

    let local = await httpProbe(localUrl, expectedName);
    let tunnel = publicHost ? await httpProbe(`https://${publicHost}/health`, expectedName) : { up: true, unconfigured: true };
    let isUp = local.up && (tunnel.unconfigured || tunnel.up);
    let failReason = isUp ? "" : (!local.up ? `local ${local.reason ?? "unreachable"}` : `tunnel ${tunnel.reason ?? "unreachable"}`);

    if (isUp) {
      if (svcState.status === "down") {
        transitions.push({ service: key, from: "down", to: "up", message: `${taskName} recovered` });
        if (!resolveServiceIncidents(key)) {
          recordIncident(key, "warning", `${taskName} recovered`, "recovered");
        }
      }
      svcState.status = "up";
      svcState.consecutive_fails = 0;
      svcState.last_ok_at = nowIso;
    } else {
      svcState.consecutive_fails = (svcState.consecutive_fails ?? 0) + 1;
      if (svcState.consecutive_fails >= 2) {
        if (svcState.status !== "down") {
          transitions.push({ service: key, from: svcState.status, to: "down", message: `${taskName} down (${failReason})` });
          recordIncident(key, "critical", `${taskName} down (${failReason})`, "open");
        }
        svcState.status = "down";

        // Attempt auto-restart (capped at MAX_RESTARTS_PER_HOUR, with post-restart warmup cooldown)
        const cooldownMs = opts.restartCooldownMs ?? RESTART_COOLDOWN_MS;
        const inCooldown = svcState.last_restart_ms && (nowMs - svcState.last_restart_ms) < cooldownMs;
        const restarts1h = pruneWindow(svcState.restarts, nowMs, HOUR_MS);
        if (inCooldown) {
          // Still warming up from a recent restart; do not kill mid-warmup
        } else if (restarts1h.length < MAX_RESTARTS_PER_HOUR) {
          svcState.restarts.push(nowMs);
          svcState.last_restart_ms = nowMs;
          const count1h = restarts1h.length + 1;
          recordIncident(key, "warning", `Auto-restarting ${taskName} (${count1h} of ${MAX_RESTARTS_PER_HOUR} this hour)`, "open");
          restartTask(taskName);
          for (let i = 0; i < 15; i++) {
            await sleep(1000);
            local = await httpProbe(localUrl, expectedName);
            if (local.up) break;
          }
          if (local.up) {
            tunnel = publicHost ? await httpProbe(`https://${publicHost}/health`, expectedName) : { up: true, unconfigured: true };
            if (tunnel.unconfigured || tunnel.up) {
              isUp = true;
              failReason = "";
              svcState.status = "up";
              svcState.consecutive_fails = 0;
              svcState.last_ok_at = nowIso;
              transitions.push({ service: key, from: "down", to: "up", message: `${taskName} auto-recovered after restart` });
              if (!resolveServiceIncidents(key)) {
                recordIncident(key, "warning", `${taskName} auto-recovered after restart`, "recovered");
              }
            } else {
              failReason = `tunnel ${tunnel.reason ?? "unreachable"}`;
            }
          } else {
            failReason = `local ${local.reason ?? "unreachable"}`;
          }
        } else {
          recordIncident(key, "critical", `${taskName} restart throttle reached (${MAX_RESTARTS_PER_HOUR} per hour)`, "open");
        }
      }
    }

    state.services[key] = svcState;
    if (local.up && typeof local.latency_ms === "number" && Number.isFinite(local.latency_ms)) {
      svcState.latencies = [...(svcState.latencies ?? []), Math.round(local.latency_ms)].slice(-MAX_LATENCY_SAMPLES);
    }
    const status = !local.up ? "down" : (tunnel.unconfigured || tunnel.up) ? "up" : "degraded";
    const endpoint = {
      status,
      local_ok: Boolean(local.up),
      tunnel_ok: tunnel.unconfigured ? null : Boolean(tunnel.up),
      latency_ms: typeof local.latency_ms === "number" && Number.isFinite(local.latency_ms)
        ? Math.max(0, Math.min(600_000, Math.round(local.latency_ms)))
        : null,
      restarts_24h: Math.min(100_000, svcState.restarts.length),
      last_ok_at: toIsoOrNull(svcState.last_ok_at),
    };
    if (status !== "up") {
      const detail = sanitizeMessage(failReason, 200);
      if (detail) endpoint.detail = detail;
    }
    return { endpoint, body: local.body ?? null };
  }

  const bridgeRes = await checkHttpService(
    "bridge",
    "Astral Bridge",
    `http://127.0.0.1:${bridgeEnv.ASTRAL_BRIDGE_PORT || 8788}/health`,
    "astral-bridge",
    bridgeEnv.ASTRAL_BRIDGE_PUBLIC_HOST || null,
  );
  const routerRes = await checkHttpService(
    "router",
    "Astral Router",
    `http://127.0.0.1:${routerEnv.ASTRAL_ROUTER_PORT || 8791}/health`,
    "astral-router",
    routerEnv.ASTRAL_ROUTER_PUBLIC_HOST || null,
  );
  const bridgeInfo = bridgeRes.endpoint;
  const routerInfo = routerRes.endpoint;

  const ownedIngest = opts.ownedIngest ?? !opts.inspectTask;
  const useAsyncCortex = !opts.runCortex && opts.asyncSubprocesses === true;
  let ingestResultApplied = false;

  // Apply async ingest completion handed off by daemon loop (or execute inline when caller supplies runIngestCycle)
  if (ownedIngest) {
    let incomingIngest = opts.ingestResult ?? null;
    const prevIngestMs = state.last_ingest_cycle?.last_run_ms ?? 0;
    const ingestDue = !prevIngestMs || nowMs - prevIngestMs >= INGEST_INTERVAL_MS || Boolean(opts.forceIngest);
    if (!incomingIngest && ingestDue && typeof opts.runIngestCycle === "function") {
      incomingIngest = await opts.runIngestCycle({ stateDir, nowMs });
    }
    if (incomingIngest) {
      ingestResultApplied = true;
      const runMs = typeof incomingIngest.last_run_ms === "number" ? incomingIngest.last_run_ms : nowMs;
      const runAt = toIsoOrNull(incomingIngest.last_run_at) ?? new Date(runMs).toISOString();
      state.last_ingest_cycle = {
        ok: Boolean(incomingIngest.ok),
        exit_code: Number.isInteger(incomingIngest.exit_code) ? incomingIngest.exit_code : (incomingIngest.ok ? 0 : 1),
        last_run_ms: runMs,
        last_run_at: runAt,
        duration_ms: toCount(incomingIngest.duration_ms),
        steps: incomingIngest.steps ?? {},
        error: incomingIngest.error ? sanitizeMessage(incomingIngest.error, 160) : null,
      };
      if (incomingIngest.ok) {
        if (state.ingest_cycle_ok === false) {
          transitions.push({ service: "ingest", from: "degraded", to: "ok", message: "Watchdog ingest cycle recovered" });
        }
        resolveServiceIncidents("ingest");
        state.ingest_cycle_ok = true;
      } else {
        if (state.ingest_cycle_ok !== false) {
          const msg = `Watchdog ingest cycle failed: ${state.last_ingest_cycle.error || `exit ${state.last_ingest_cycle.exit_code}`}`;
          transitions.push({ service: "ingest", from: "ok", to: "degraded", message: msg });
          recordIncident("ingest", "warning", msg, "open");
        }
        state.ingest_cycle_ok = false;
      }
    }
  }

  // Cortex status, audit & lock recovery run on 15-min cadence (or first run / fresh ingest completion)
  // so 60-second ticks perform ONLY lightweight in-process HTTP fetch() probes (0 child processes).
  const needPeriodicCheck =
    !state.last_audit
    || !state.last_cortex_status
    || (!ownedIngest && Boolean(state.last_ingest_bad))
    || ingestResultApplied
    || nowMs - (state.last_audit_ms ?? 0) >= AUDIT_INTERVAL_MS
    || Boolean(opts.forceSubprocessCheck)
    || Boolean(opts.inspectTask);

  const cortexStatus = needPeriodicCheck
    ? (useAsyncCortex ? await runCortexJsonAsync(["status"], 30_000) : runCortex(["status"]))
    : state.last_cortex_status;
  if (needPeriodicCheck && cortexStatus) {
    state.last_cortex_status = cortexStatus;
  }

  // Recover any stale dead-PID lock files across ingest-watch and Cortex ledger
  const locksRecovered = [];
  if (needPeriodicCheck) {
    if (recoverStaleLock(join(stateDir, "ingest-watch.lock"), nowMs)) {
      locksRecovered.push("ingest-watch.lock");
    }
    const ledgerLock = opts.ledgerLockPath ?? join(cortexStatus?.home_dir ?? join(aiSessionsDir, "cortex-home"), "ledger", ".append.lock");
    if (recoverStaleLock(ledgerLock, nowMs)) {
      locksRecovered.push("ledger/.append.lock");
    }
  }

  // Automated SQLite maintenance: daily or when WAL >= adaptive threshold (or emergency ceiling)
  const dbPath = opts.cortexDbPath ?? cortexStatus?.index_path ?? state.last_maintain?.db_path ?? null;
  let currentWalBytes = state.last_maintain?.wal_bytes_after ?? state.last_maintain?.wal_bytes ?? 0;
  if (dbPath && existsSync(`${dbPath}-wal`)) {
    try { currentWalBytes = statSync(`${dbPath}-wal`).size; } catch { /* ignore */ }
  }
  const sysLoad = getSystemLoad() || { cpuPct: 0, onAc: true, batteryPct: 100 };
  const safeCpuPct = typeof sysLoad.cpuPct === "number" && Number.isFinite(sysLoad.cpuPct) ? sysLoad.cpuPct : 0;
  const safeOnAc = sysLoad.onAc !== false;
  const safeBatteryPct = typeof sysLoad.batteryPct === "number" && Number.isFinite(sysLoad.batteryPct) ? sysLoad.batteryPct : 100;
  learner.recordSample({ ts: nowMs, cpuPct: safeCpuPct, walBytes: currentWalBytes, onAc: safeOnAc, batteryPct: safeBatteryPct });

  const effectiveWalThreshold = learner.effectiveWalThresholdBytes(WAL_THRESHOLD_BYTES);
  const emergencyWal = currentWalBytes >= EMERGENCY_WAL_BYTES || learner.computeWalGrowthKbPerMin() >= EMERGENCY_WAL_GROWTH_KB_PER_MIN;
  const sinceMaintainMs = state.last_maintain_ms ? nowMs - state.last_maintain_ms : Infinity;
  const sinceMaintainAttemptMs = state.last_maintain_attempt_ms ? nowMs - state.last_maintain_attempt_ms : Infinity;
  const needMaintain =
    Boolean(opts.forceMaintenance)
    || (sinceMaintainAttemptMs >= INGEST_INTERVAL_MS && (
      !state.last_maintain_ms
      || sinceMaintainMs >= MAINTENANCE_INTERVAL_MS
      || ((emergencyWal || currentWalBytes >= effectiveWalThreshold) && sinceMaintainMs >= INGEST_INTERVAL_MS)
    ));
  let maintainDecision = null;
  if (needMaintain && !opts.maintainResult && !opts.forceMaintenance) {
    maintainDecision = learner.shouldDeferMaintenance({
      ts: nowMs,
      cpuPct: safeCpuPct,
      onAc: safeOnAc,
      batteryPct: safeBatteryPct,
      walBytes: currentWalBytes,
      rng,
    });
  }
  let maintain = state.last_maintain ?? null;
  if (opts.maintainResult) {
    maintain = opts.maintainResult;
    state.last_maintain = opts.maintainResult;
    state.last_maintain_ms = typeof opts.maintainResultMs === "number" ? opts.maintainResultMs : nowMs;
    state.last_maintain_attempt_ms = state.last_maintain_ms;
    if (opts.maintainResult.quick_check && opts.maintainResult.quick_check.ok === false) {
      transitions.push({ service: "cortex", from: "up", to: "down", message: "Cortex SQLite quick_check failed" });
      recordIncident("cortex", "critical", "Cortex SQLite quick_check failed", "open");
    }
  } else if (needMaintain && !opts.deferMaintenance && !maintainDecision?.defer) {
    state.last_maintain_attempt_ms = nowMs;
    const mArgs = currentWalBytes >= effectiveWalThreshold || emergencyWal || opts.forceMaintenance ? ["maintain", "--force"] : ["maintain"];
    const freshMaintain = useAsyncCortex ? await runCortexJsonAsync(mArgs, 60_000) : runCortex(mArgs);
    if (freshMaintain) {
      maintain = freshMaintain;
      state.last_maintain = freshMaintain;
      state.last_maintain_ms = nowMs;
      if (freshMaintain.quick_check && freshMaintain.quick_check.ok === false) {
        transitions.push({ service: "cortex", from: "up", to: "down", message: "Cortex SQLite quick_check failed" });
        recordIncident("cortex", "critical", "Cortex SQLite quick_check failed", "open");
      }
    } else {
      learner.recordSample({ ts: nowMs, cpuPct: safeCpuPct, walBytes: currentWalBytes, onAc: safeOnAc, batteryPct: safeBatteryPct, failed: true });
    }
  }

  let ingestTask = {};
  let ingestTaskBad = false;
  if (ownedIngest) {
    const cycle = state.last_ingest_cycle ?? null;
    const cycleRunMs = cycle?.last_run_ms ?? 0;
    const cycleStale = cycleRunMs > 0 && nowMs - cycleRunMs > INGEST_STALE_MS;
    ingestTaskBad = Boolean(cycle && (!cycle.ok || cycleStale));
    ingestTask = cycle
      ? { state: opts.ingestInFlight ? "Running" : "Ready", last_result: cycle.exit_code, last_run: cycle.last_run_at }
      : {};
    state.last_ingest_task = ingestTask;
    state.last_ingest_bad = ingestTaskBad;
  } else {
    ingestTask = needPeriodicCheck ? inspectTask("Astral Cortex Ingest Watch") : (state.last_ingest_task ?? {});
    if (needPeriodicCheck) {
      state.last_ingest_task = ingestTask;
    }
    const lastRunMs = ingestTask?.last_run ? Date.parse(ingestTask.last_run) : 0;
    // Windows Task Scheduler codes: 0 = success, 267009 (0x41301) = currently running, 267011 (0x41303) = not yet run
    const isBenignTaskCode = ingestTask?.last_result === 0 || ingestTask?.last_result === 267009 || ingestTask?.last_result === 267011;
    const isIngestRunning = String(ingestTask?.state || "").toLowerCase() === "running" || ingestTask?.last_result === 267009;
    ingestTaskBad =
      !isIngestRunning && (
        (typeof ingestTask?.last_result === "number" && !isBenignTaskCode)
        || (lastRunMs > 0 && nowMs - lastRunMs > INGEST_STALE_MS)
      );
    state.last_ingest_bad = ingestTaskBad;

    if (needPeriodicCheck && ingestTaskBad) {
      recordIncident("ingest", "warning", "Astral Cortex Ingest Watch stale or non-zero; triggering catch-up", "open");
      restartTask("Astral Cortex Ingest Watch");
    }
  }

  const needAudit = !state.last_audit || nowMs - (state.last_audit_ms ?? 0) >= AUDIT_INTERVAL_MS || ingestResultApplied || (!ownedIngest && ingestTaskBad) || !cortexStatus;
  let audit = state.last_audit;
  if (needAudit) {
    const freshAudit = useAsyncCortex
      ? await runCortexJsonAsync(["audit", "--state-dir", stateDir], 30_000)
      : runCortex(["audit", "--state-dir", stateDir]);
    if (freshAudit) {
      audit = freshAudit;
      state.last_audit = freshAudit;
      state.last_audit_ms = nowMs;
      if (Boolean(freshAudit.chains_valid ?? true)) {
        state.last_verified_at = nowIso;
      }
    }
  }

  const accuracyOk = Boolean(audit?.accuracy_ok ?? true);
  if (state.accuracy_ok !== false && !accuracyOk) {
    const issueMsg = `Accuracy audit failed: ${(audit?.issues ?? []).join("; ")}`;
    transitions.push({ service: "ingest", from: "ok", to: "degraded", message: `Cortex ${issueMsg}` });
    recordIncident("ingest", "warning", issueMsg, "open");
  } else if (state.accuracy_ok === false && accuracyOk) {
    transitions.push({ service: "ingest", from: "degraded", to: "ok", message: "Cortex accuracy audit recovered" });
    if (!resolveServiceIncidents("ingest")) {
      recordIncident("ingest", "warning", "Cortex accuracy audit recovered", "recovered");
    }
  }
  state.accuracy_ok = accuracyOk;

  const quickCheckOk = maintain?.quick_check?.ok ?? true;
  const cortexUp = Boolean(cortexStatus) && Boolean(audit?.chains_valid ?? true) && Boolean(quickCheckOk);
  const ingestStatus = !cortexUp ? "down" : (!accuracyOk || ingestTaskBad ? "degraded" : "up");

  const overall =
    bridgeInfo.status === "down" && routerInfo.status === "down"
      ? "outage"
      : bridgeInfo.status !== "up" || routerInfo.status !== "up" || !cortexUp || ingestStatus !== "up"
        ? "degraded"
        : "healthy";

  const rawExitCode = ingestTask?.last_result;
  const lastExitCode =
    typeof rawExitCode === "number" && Number.isInteger(rawExitCode) && rawExitCode >= -0x8000_0000 && rawExitCode <= 0xffff_ffff
      ? rawExitCode
      : null;

  const snapshot = {
    schema_version: "1.0.0",
    node: sanitizeMessage(opts.node ?? process.env.ASTRAL_BRIDGE_NODE ?? hostname(), 32) || "pc-1",
    reported_at: nowIso,
    overall,
    services: {
      bridge: bridgeInfo,
      router: routerInfo,
      cortex: {
        status: cortexUp ? "up" : "down",
        chains_valid: Boolean(audit?.chains_valid ?? true),
        engrams_total: toCount(audit?.engrams_total ?? cortexStatus?.counts?.total),
        engrams_kept: toCount(audit?.engrams_kept),
        engrams_saved: toCount(audit?.engrams_saved),
        reading_off: Boolean(cortexStatus?.reading_off ?? false),
        writing_off: Boolean(cortexStatus?.writing_off ?? false),
        last_verified_at: toIsoOrNull(state.last_verified_at),
      },
      ingest: {
        status: ingestStatus,
        last_run_at: toIsoOrNull(ingestTask?.last_run),
        last_exit_code: lastExitCode,
        files_tracked: toCount(audit?.files_tracked),
        subagents_tracked: toCount(audit?.subagents_tracked),
        accuracy_ok: accuracyOk,
        parse_errors_24h: toCount(audit?.parse_errors_24h),
        by_source: normalizeBySource(audit?.by_source),
      },
    },
    incidents: (state.incidents ?? []).slice(0, MAX_INCIDENTS).map((i) => normalizeIncident(i, nowIso)),
  };
  enforceSnapshotSize(snapshot);

  // Persist state & telemetry snapshots (strict 1.0.0 snapshot for Memoria; extended diagnostics local-only)
  state.learner = learner.toJSON();
  saveWatchdogState(stateFile, state);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(latestFile, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
  appendRotatedJsonl(jsonlFile, snapshot);

  if (ingestResultApplied || !existsSync(selfLearningFile) || Boolean(opts.forceMetaLoop)) {
    try {
      updateSelfLearningState(selfLearningFile, {
        nowMs,
        watchdog: learner.summary(),
        breaker: bridgeRes.body?.router_proxy?.breaker ?? null,
      });
    } catch {
      // Fail-safe: never crash watchdog pass on meta-loop write errors
    }
  }

  const busUnread = await countBusUnread();
  const localDiagnostics = {
    reported_at: nowIso,
    node: snapshot.node,
    overall: snapshot.overall,
    latency_stats: {
      bridge: {
        p50_ms: percentile(state.services.bridge?.latencies, 50),
        p95_ms: percentile(state.services.bridge?.latencies, 95),
        samples: (state.services.bridge?.latencies ?? []).length,
      },
      router: {
        p50_ms: percentile(state.services.router?.latencies, 50),
        p95_ms: percentile(state.services.router?.latencies, 95),
        samples: (state.services.router?.latencies ?? []).length,
      },
    },
    cortex_db: maintain
      ? {
          db_bytes: toCount(maintain.db_bytes),
          wal_bytes: toCount(maintain.wal_bytes_after ?? maintain.wal_bytes),
          quick_check_ok: Boolean(maintain.quick_check?.ok ?? true),
          wal_checkpointed: Boolean(maintain.wal_checkpointed ?? maintain.checkpoint),
          artifact_count: toCount(maintain.artifacts_count ?? maintain.artifact_count),
          last_maintain_at: state.last_maintain_ms ? new Date(state.last_maintain_ms).toISOString() : null,
        }
      : null,
    bridge_router_proxy: bridgeRes.body?.router_proxy ?? null,
    bus_unread: toCount(busUnread),
    locks_recovered: locksRecovered,
    learner: learner.summary(),
    maintain_decision: maintainDecision,
  };
  writeFileSync(localDiagFile, JSON.stringify(localDiagnostics, null, 2) + "\n", "utf8");

  // Alerts on transitions ONLY (zero spam while unchanged)
  for (const tr of transitions) {
    sendToast(`Astral ${tr.service}: ${tr.to.toUpperCase()}`, sanitizeMessage(tr.message));
    const webhookUrl = envCfg.ASTRAL_ALERT_WEBHOOK_URL || process.env.ASTRAL_ALERT_WEBHOOK_URL;
    if (webhookUrl) {
      await postJson(webhookUrl, {
        event: "astral_watchdog_transition",
        node: snapshot.node,
        reported_at: nowIso,
        service: tr.service,
        from: tr.from,
        to: tr.to,
        message: sanitizeMessage(tr.message),
      });
    }
  }

  // Live push to Memoria Core (fail-safe: network errors never crash watchdog)
  const pushed = await pushToMemoria(envCfg, postJson, snapshot, opts.beatSec);

  if (opts.heartbeatPath) {
    writeHeartbeat(opts.heartbeatPath, {
      ts: nowMs,
      interval_sec: opts.intervalSec ?? 60,
      last_ingest_ts: state.last_ingest_cycle?.last_run_ms ?? null,
      last_maintain_ts: state.last_maintain_ms ?? null,
    });
  }

  return { snapshot, localDiagnostics, transitions, pushed, state, maintainDecision };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const stateDirIdx = args.indexOf("--state-dir");
  const stateDir = stateDirIdx >= 0 && args[stateDirIdx + 1] ? resolve(args[stateDirIdx + 1]) : join(DEFAULT_AI_SESSIONS, "state");
  const isDaemon = args.includes("--daemon");
  const intervalIdx = args.indexOf("--interval");
  const intervalSec = Math.max(15, Number(intervalIdx >= 0 && args[intervalIdx + 1] ? args[intervalIdx + 1] : 60) || 60);
  const lockPath = join(stateDir, "watchdog.lock");
  const heartbeatPath = join(stateDir, "watchdog.heartbeat");
  const stateFile = join(stateDir, "watchdog-state.json");
  if (!acquireWatchdogLock(lockPath)) {
    process.exit(0);
  }
  const cleanup = () => releaseWatchdogLock(lockPath);
  process.on("SIGINT", () => { cleanup(); process.exit(0); });
  process.on("SIGTERM", () => { cleanup(); process.exit(0); });
  try {
    if (isDaemon) {
      let ingestInFlight = false;
      let pendingIngestResult = null;
      let maintainInFlight = false;
      let pendingMaintainResult = null;
      let pendingMaintainMs = null;

      const initState = loadWatchdogState(stateFile);
      let lastIngestTs = initState.last_ingest_cycle?.last_run_ms ?? null;
      let lastMaintainTs = initState.last_maintain_ms ?? null;
      let lastMaintainAttemptTs = initState.last_maintain_attempt_ms ?? null;
      const touchHb = () => {
        try {
          writeHeartbeat(heartbeatPath, {
            ts: Date.now(),
            interval_sec: intervalSec,
            last_ingest_ts: lastIngestTs,
            last_maintain_ts: lastMaintainTs,
          });
        } catch { /* never crash on transient fs error */ }
      };
      touchHb();
      let beating = false;
      setInterval(() => {
        if (beating) return;
        beating = true;
        void sendBeat({ stateDir }).finally(() => { beating = false; });
      }, BEAT_SEC * 1000);

      while (true) {
        const tickNow = Date.now();
        touchHb();
        const ingestToApply = pendingIngestResult;
        pendingIngestResult = null;
        const maintainToApply = pendingMaintainResult;
        const maintainMsToApply = pendingMaintainMs;
        pendingMaintainResult = null;
        pendingMaintainMs = null;

        try {
          const res = await runWatchdogPass({
            stateDir,
            ownedIngest: true,
            asyncSubprocesses: true,
            deferMaintenance: true,
            ingestInFlight,
            ingestResult: ingestToApply,
            maintainResult: maintainToApply,
            maintainResultMs: maintainMsToApply,
            heartbeatPath,
            intervalSec,
            beatSec: BEAT_SEC,
          });
          lastIngestTs = res.state.last_ingest_cycle?.last_run_ms ?? lastIngestTs;
          lastMaintainTs = res.state.last_maintain_ms ?? lastMaintainTs;

          // Launch non-overlapping async 15-min ingest-watch + digest + cloud sync
          const ingestDue = !lastIngestTs || tickNow - lastIngestTs >= INGEST_INTERVAL_MS;
          if (ingestDue && !ingestInFlight) {
            ingestInFlight = true;
            defaultRunIngestCycle({ astralRoot: ASTRAL_ROOT })
              .then((r) => { pendingIngestResult = r; })
              .catch((err) => {
                pendingIngestResult = {
                  ok: false,
                  exit_code: 1,
                  last_run_ms: Date.now(),
                  last_run_at: new Date().toISOString(),
                  duration_ms: 0,
                  steps: {},
                  error: sanitizeMessage(err?.message ?? err, 160),
                };
              })
              .finally(() => { ingestInFlight = false; });
          }

          // Launch non-overlapping async daily SQLite maintain (or WAL >= adaptive threshold / emergency ceiling)
          const dbPath = res.state.last_cortex_status?.index_path ?? res.state.last_maintain?.db_path ?? null;
          let walBytes = res.state.last_maintain?.wal_bytes_after ?? res.state.last_maintain?.wal_bytes ?? 0;
          if (dbPath && existsSync(`${dbPath}-wal`)) {
            try { walBytes = statSync(`${dbPath}-wal`).size; } catch { /* ignore */ }
          }
          const daemonLearner = new IdleWalLearner(res.state.learner);
          const effectiveWalThreshold = daemonLearner.effectiveWalThresholdBytes(WAL_THRESHOLD_BYTES);
          const emergencyWal = walBytes >= EMERGENCY_WAL_BYTES || daemonLearner.computeWalGrowthKbPerMin() >= EMERGENCY_WAL_GROWTH_KB_PER_MIN;
          const sinceMaintainMs = lastMaintainTs ? tickNow - lastMaintainTs : Infinity;
          const sinceMaintainAttemptMs = lastMaintainAttemptTs ? tickNow - lastMaintainAttemptTs : Infinity;
          const maintainDue = sinceMaintainAttemptMs >= INGEST_INTERVAL_MS && (!lastMaintainTs || sinceMaintainMs >= MAINTENANCE_INTERVAL_MS || ((emergencyWal || walBytes >= effectiveWalThreshold) && sinceMaintainMs >= INGEST_INTERVAL_MS));
          if (maintainDue && !maintainInFlight && !res.maintainDecision?.defer) {
            maintainInFlight = true;
            lastMaintainAttemptTs = tickNow;
            const mArgs = walBytes >= effectiveWalThreshold || emergencyWal ? ["maintain", "--force"] : ["maintain"];
            runCortexJsonAsync(mArgs, 90_000)
              .then((m) => {
                if (m) {
                  pendingMaintainResult = m;
                  pendingMaintainMs = Date.now();
                }
              })
              .catch(() => { /* ignore transient maintain errors */ })
              .finally(() => { maintainInFlight = false; });
          }
        } catch {
          // Never crash the resident watchdog loop on transient errors
        }
        touchHb();
        await new Promise((r) => setTimeout(r, intervalSec * 1000));
      }
    } else {
      const res = await runWatchdogPass({
        stateDir,
        ownedIngest: true,
        asyncSubprocesses: true,
        runIngestCycle: args.includes("--with-ingest") ? () => defaultRunIngestCycle({ astralRoot: ASTRAL_ROOT }) : undefined,
        heartbeatPath,
        intervalSec,
      });
      console.log(JSON.stringify(res.snapshot, null, 2));
    }
  } finally {
    cleanup();
  }
}
