#!/usr/bin/env node
// Zero-token Astral Telemetry Watchdog, Self-Heal Auto-Restarter & Memoria Core Telemetry Pusher.
// Plain Node.js (>=22), zero external deps, zero LLM calls, zero PII/local-paths/secrets in telemetry.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ASTRAL_ROOT = resolve(process.env.ASTRAL_ROOT ?? resolve(__dirname, "..", ".."));
const DEFAULT_AI_SESSIONS = resolve(process.env.ASTRAL_AI_SESSIONS_DIR ?? join(ASTRAL_ROOT, "ai-sessions"));
const MAX_JSONL_BYTES = 1024 * 1024; // 1 MB
const MAX_RESTARTS_PER_HOUR = 5;
const RESTART_COOLDOWN_MS = 180 * 1000; // Allow slow warmups (e.g. REA bundle hashing + cloudflared) to finish
const AUDIT_INTERVAL_MS = 15 * 60 * 1000;
const INGEST_STALE_MS = 45 * 60 * 1000;
const LOCK_STALE_MS = 5 * 60 * 1000;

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

async function defaultHttpProbe(url, expectedName) {
  const started = performance.now();
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(8000) });
    const latency = Math.round(performance.now() - started);
    if (!resp.ok) {
      return { up: false, status_code: resp.status, latency_ms: latency, reason: `HTTP ${resp.status}` };
    }
    if (expectedName) {
      const data = await resp.json().catch(() => null);
      if (data?.name !== expectedName) {
        return { up: false, status_code: resp.status, latency_ms: latency, reason: "Unexpected service identity" };
      }
    }
    return { up: true, status_code: resp.status, latency_ms: latency };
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

function pruneHour(timestamps, nowMs) {
  return (timestamps ?? []).filter((t) => nowMs - t < 60 * 60 * 1000);
}

/** Strips any accidental local paths or secrets from incident messages before telemetry export. */
export function sanitizeMessage(msg) {
  return String(msg ?? "")
    .replace(/[A-Za-z]:\\[^\s"']+/g, "<path>")
    .replace(/\/Users\/[^\s"']+/g, "<path>")
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,})\b/g, "<redacted>")
    .slice(0, 200);
}

export function loadWatchdogState(stateFile) {
  if (!existsSync(stateFile)) {
    return {
      services: {
        bridge: { status: "unknown", consecutive_fails: 0, restarts: [] },
        router: { status: "unknown", consecutive_fails: 0, restarts: [] },
      },
      accuracy_ok: true,
      last_audit_ms: 0,
      last_audit: null,
      incidents: [],
    };
  }
  try {
    return JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    return {
      services: {
        bridge: { status: "unknown", consecutive_fails: 0, restarts: [] },
        router: { status: "unknown", consecutive_fails: 0, restarts: [] },
      },
      accuracy_ok: true,
      last_audit_ms: 0,
      last_audit: null,
      incidents: [],
    };
  }
}

export function saveWatchdogState(stateFile, state) {
  mkdirSync(dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
  renameSync(tmp, stateFile);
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
  const stateFile = join(stateDir, "watchdog-state.json");
  const latestFile = join(stateDir, "telemetry-latest.json");
  const jsonlFile = join(stateDir, "telemetry.jsonl");
  const envCfg = opts.envCfg ?? parseEnvFile(join(stateDir, "watchdog.env"));

  const bridgeEnv = opts.bridgeEnv ?? parseEnvFile(join(ASTRAL_ROOT, "bridge", ".env"));
  const routerEnv = opts.routerEnv ?? parseEnvFile(join(ASTRAL_ROOT, "router", ".env"));

  const httpProbe = opts.httpProbe ?? defaultHttpProbe;
  const runCortex = opts.runCortex ?? defaultRunCortex;
  const inspectTask = opts.inspectTask ?? defaultInspectTask;
  const restartTask = opts.restartTask ?? defaultRestartTask;
  const sendToast = opts.sendToast ?? defaultSendToast;
  const postJson = opts.postJson ?? defaultPostJson;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  const state = loadWatchdogState(stateFile);
  const transitions = [];
  const newIncidents = [];

  const recordIncident = (service, severity, message) => {
    const inc = { at: nowIso, service, severity, message: sanitizeMessage(message) };
    newIncidents.push(inc);
    state.incidents = [inc, ...(state.incidents ?? [])].slice(0, 20);
  };

  async function checkHttpService(key, taskName, localUrl, expectedName, publicHost) {
    const svcState = state.services[key] ?? { status: "unknown", consecutive_fails: 0, restarts: [] };
    svcState.restarts = pruneHour(svcState.restarts, nowMs);

    let local = await httpProbe(localUrl, expectedName);
    let tunnel = publicHost ? await httpProbe(`https://${publicHost}/health`, expectedName) : { up: true, unconfigured: true };
    let isUp = local.up && (tunnel.unconfigured || tunnel.up);

    if (isUp) {
      if (svcState.status === "down") {
        transitions.push({ service: key, from: "down", to: "up", message: `${taskName} recovered` });
        recordIncident(key, "info", `${taskName} recovered`);
      }
      svcState.status = "up";
      svcState.consecutive_fails = 0;
    } else {
      svcState.consecutive_fails = (svcState.consecutive_fails ?? 0) + 1;
      const failReason = !local.up ? `local ${local.reason}` : `tunnel ${tunnel.reason}`;
      if (svcState.consecutive_fails >= 2) {
        if (svcState.status !== "down") {
          transitions.push({ service: key, from: svcState.status, to: "down", message: `${taskName} down (${failReason})` });
          recordIncident(key, "critical", `${taskName} down (${failReason})`);
        }
        svcState.status = "down";

        // Attempt auto-restart (capped at MAX_RESTARTS_PER_HOUR, with post-restart warmup cooldown)
        const cooldownMs = opts.restartCooldownMs ?? RESTART_COOLDOWN_MS;
        const inCooldown = svcState.last_restart_ms && (nowMs - svcState.last_restart_ms) < cooldownMs;
        if (inCooldown) {
          // Still warming up from a recent restart; do not kill mid-warmup
        } else if (svcState.restarts.length < MAX_RESTARTS_PER_HOUR) {
          svcState.restarts.push(nowMs);
          svcState.last_restart_ms = nowMs;
          recordIncident(key, "warn", `Auto-restarting ${taskName} (${svcState.restarts.length}/${MAX_RESTARTS_PER_HOUR} this hour)`);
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
              svcState.status = "up";
              svcState.consecutive_fails = 0;
              transitions.push({ service: key, from: "down", to: "up", message: `${taskName} auto-recovered after restart` });
              recordIncident(key, "info", `${taskName} auto-recovered after restart`);
            }
          }
        } else {
          recordIncident(key, "critical", `${taskName} restart throttle reached (${MAX_RESTARTS_PER_HOUR}/hr)`);
        }
      }
    }

    state.services[key] = svcState;
    return {
      status: isUp ? "up" : "down",
      latency_ms: local.latency_ms ?? null,
      tunnel_status: tunnel.unconfigured ? "unconfigured" : (tunnel.up ? "up" : "down"),
      restarts_1h: svcState.restarts.length,
    };
  }

  const bridgeInfo = await checkHttpService(
    "bridge",
    "Astral Bridge",
    `http://127.0.0.1:${bridgeEnv.ASTRAL_BRIDGE_PORT || 8788}/health`,
    "astral-bridge",
    bridgeEnv.ASTRAL_BRIDGE_PUBLIC_HOST || null,
  );
  const routerInfo = await checkHttpService(
    "router",
    "Astral Router",
    `http://127.0.0.1:${routerEnv.ASTRAL_ROUTER_PORT || 8791}/health`,
    "astral-router",
    routerEnv.ASTRAL_ROUTER_PUBLIC_HOST || null,
  );

  // Cortex status, Scheduled Task inspection & audit run on 15-min cadence (or first run / unhealthy)
  // so 60-second ticks perform ONLY lightweight in-process HTTP fetch() probes (0 child processes).
  const needPeriodicCheck =
    !state.last_audit
    || !state.last_cortex_status
    || Boolean(state.last_ingest_bad)
    || nowMs - (state.last_audit_ms ?? 0) >= AUDIT_INTERVAL_MS
    || Boolean(opts.forceSubprocessCheck)
    || Boolean(opts.inspectTask);

  const cortexStatus = needPeriodicCheck ? runCortex(["status"]) : state.last_cortex_status;
  if (needPeriodicCheck && cortexStatus) {
    state.last_cortex_status = cortexStatus;
  }

  const ingestTask = needPeriodicCheck ? inspectTask("Astral Cortex Ingest Watch") : (state.last_ingest_task ?? {});
  if (needPeriodicCheck) {
    state.last_ingest_task = ingestTask;
  }
  const lastRunMs = ingestTask?.last_run ? Date.parse(ingestTask.last_run) : 0;
  // Windows Task Scheduler codes: 0 = success, 267009 (0x41301) = currently running, 267011 (0x41303) = not yet run
  const isBenignTaskCode = ingestTask?.last_result === 0 || ingestTask?.last_result === 267009 || ingestTask?.last_result === 267011;
  const isIngestRunning = String(ingestTask?.state || "").toLowerCase() === "running" || ingestTask?.last_result === 267009;
  const ingestTaskBad =
    !isIngestRunning && (
      (typeof ingestTask?.last_result === "number" && !isBenignTaskCode)
      || (lastRunMs > 0 && nowMs - lastRunMs > INGEST_STALE_MS)
    );
  state.last_ingest_bad = ingestTaskBad;

  if (needPeriodicCheck && ingestTaskBad) {
    recordIncident("ingest", "warn", "Astral Cortex Ingest Watch stale or non-zero; triggering catch-up");
    restartTask("Astral Cortex Ingest Watch");
  }

  const needAudit = !state.last_audit || nowMs - (state.last_audit_ms ?? 0) >= AUDIT_INTERVAL_MS || ingestTaskBad || !cortexStatus;
  let audit = state.last_audit;
  if (needAudit) {
    const freshAudit = runCortex(["audit", "--state-dir", stateDir]);
    if (freshAudit) {
      audit = freshAudit;
      state.last_audit = freshAudit;
      state.last_audit_ms = nowMs;
    }
  }

  const accuracyOk = Boolean(audit?.accuracy_ok ?? true);
  if (state.accuracy_ok !== false && !accuracyOk) {
    transitions.push({ service: "ingest", from: "ok", to: "degraded", message: `Cortex accuracy audit failed: ${(audit?.issues ?? []).join("; ")}` });
    recordIncident("ingest", "warn", `Accuracy audit failed: ${(audit?.issues ?? []).join("; ")}`);
  } else if (state.accuracy_ok === false && accuracyOk) {
    transitions.push({ service: "ingest", from: "degraded", to: "ok", message: "Cortex accuracy audit recovered" });
    recordIncident("ingest", "info", "Cortex accuracy audit recovered");
  }
  state.accuracy_ok = accuracyOk;

  const cortexUp = Boolean(cortexStatus) && Boolean(audit?.chains_valid ?? true);
  const ingestStatus = !cortexUp ? "down" : (!accuracyOk || ingestTaskBad ? "degraded" : "up");

  const overall =
    bridgeInfo.status === "down" && routerInfo.status === "down"
      ? "down"
      : bridgeInfo.status === "down" || routerInfo.status === "down" || !cortexUp || ingestStatus !== "up"
        ? "degraded"
        : "healthy";

  const snapshot = {
    schema_version: "1.0.0",
    node: opts.node ?? process.env.ASTRAL_BRIDGE_NODE ?? hostname(),
    reported_at: nowIso,
    overall,
    services: {
      bridge: bridgeInfo,
      router: routerInfo,
      cortex: {
        status: cortexUp ? "up" : "down",
        engrams_total: audit?.engrams_total ?? cortexStatus?.counts?.total ?? 0,
        engrams_kept: audit?.engrams_kept ?? 0,
        engrams_saved: audit?.engrams_saved ?? 0,
        chains_valid: Boolean(audit?.chains_valid ?? true),
      },
      ingest: {
        status: ingestStatus,
        accuracy_ok: accuracyOk,
        files_tracked: audit?.files_tracked ?? 0,
        subagents_tracked: audit?.subagents_tracked ?? 0,
        untracked_files: audit?.untracked_files ?? 0,
        stale_cursors: audit?.stale_cursors ?? 0,
        parse_errors_24h: audit?.parse_errors_24h ?? 0,
        last_task_result: typeof ingestTask?.last_result === "number" ? ingestTask.last_result : null,
        last_run_at: ingestTask?.last_run ?? null,
      },
    },
    incidents: (state.incidents ?? []).slice(0, 10).map((i) => ({
      at: i.at,
      service: i.service,
      severity: i.severity,
      message: sanitizeMessage(i.message),
    })),
  };

  // Persist state & telemetry snapshots
  saveWatchdogState(stateFile, state);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(latestFile, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
  appendRotatedJsonl(jsonlFile, snapshot);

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
  const memoriaUrl = (envCfg.MEMORIA_WORKER_URL || process.env.MEMORIA_WORKER_URL || "").replace(/\/+$/, "");
  const telemetryToken = envCfg.ASTRAL_TELEMETRY_TOKEN || process.env.ASTRAL_TELEMETRY_TOKEN || "";
  let pushed = false;
  if (memoriaUrl && telemetryToken) {
    pushed = await postJson(`${memoriaUrl}/api/desktop/telemetry`, snapshot, {
      "X-Telemetry-Token": telemetryToken,
    });
  }

  return { snapshot, transitions, pushed };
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
  if (!acquireWatchdogLock(lockPath)) {
    process.exit(0);
  }
  const cleanup = () => releaseWatchdogLock(lockPath);
  process.on("SIGINT", () => { cleanup(); process.exit(0); });
  process.on("SIGTERM", () => { cleanup(); process.exit(0); });
  try {
    if (isDaemon) {
      while (true) {
        try {
          await runWatchdogPass({ stateDir });
        } catch {
          // Never crash the resident watchdog loop on transient errors
        }
        await new Promise((r) => setTimeout(r, intervalSec * 1000));
      }
    } else {
      const res = await runWatchdogPass({ stateDir });
      console.log(JSON.stringify(res.snapshot, null, 2));
    }
  } finally {
    cleanup();
  }
}
