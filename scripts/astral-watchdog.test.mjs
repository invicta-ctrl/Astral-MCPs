import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  HEARTBEAT_MAX_AGE_MS,
  INGEST_INTERVAL_MS,
  MAINTENANCE_INTERVAL_MS,
  acquireWatchdogLock,
  defaultRunIngestCycle,
  isHeartbeatFresh,
  readHeartbeat,
  recoverStaleLock,
  releaseWatchdogLock,
  runWatchdogPass,
  sanitizeMessage,
  writeHeartbeat,
} from "./astral-watchdog.mjs";

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/;
const SOURCE_RE = /^[a-z0-9-]{1,32}$/;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const PRIVATE_PATTERNS = [
  /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/,
  /\\|\b[a-z]:\/|%[a-z_()0-9]+%/i,
  /(^|[\s"'`(=,;[{<|>])(\/+|~\/)[\w.~$-]|:\/(?!\/)[\w.~]|\bfile:|\$HOME\b|[\w.-]+\/[\w.-]+\/[\w.-]+\//i,
  /[\w.+%-]@[a-z0-9[]|\/\/[^\s/]*@|[?&](token|key|secret|password|auth|sig)=/i,
  /\b(sk|rk|pk|re)[-_][\w-]{8,}|\b(gh[pousr]|github_pat|xox[abprs])[-_][\w-]{8,}|\bAKIA[0-9A-Z]{8,}|\bAIza[\w-]{20,}|\beyJ[\w-]{10,}|\bbearer\s+\S{8,}|\b(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S/i,
  /(?=[a-z]*\d)(?=\d*[a-z])[a-z0-9]{24,}|[a-z0-9]{40,}|(?=[\w+=-]*[a-z])(?=[\w+=-]*[A-Z])(?=[\w+=-]*\d)[\w+=-]{32,}/,
];

function assertCleanText(value, label, min = 1, max = 200) {
  assert.equal(typeof value, "string", `${label} must be a string`);
  assert.ok(value.length >= min && value.length <= max, `${label} length ${value.length} out of [${min}, ${max}]`);
  const scrubbed = value.replace(UUID_RE, "id");
  for (const re of PRIVATE_PATTERNS) {
    assert.ok(!re.test(scrubbed), `${label} failed plain-text rule ${re}: ${value}`);
  }
}

function assertIsoOrNull(value, label) {
  if (value === null) return;
  assert.equal(typeof value, "string", `${label} must be string|null`);
  assert.ok(value.length <= 40 && ISO_RE.test(value) && Number.isFinite(Date.parse(value)), `${label} invalid ISO: ${value}`);
}

function assertValidSnapshot(snapshot) {
  const bytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
  assert.ok(bytes <= 16 * 1024, `Snapshot exceeds 16 KB: ${bytes}`);
  assert.deepEqual(Object.keys(snapshot).sort(), ["incidents", "node", "overall", "reported_at", "schema_version", "services"]);
  assert.equal(snapshot.schema_version, "1.0.0");
  assertCleanText(snapshot.node, "node", 1, 32);
  assertIsoOrNull(snapshot.reported_at, "reported_at");
  assert.ok(snapshot.reported_at !== null);
  assert.ok(["healthy", "degraded", "outage"].includes(snapshot.overall), `bad overall: ${snapshot.overall}`);

  assert.deepEqual(Object.keys(snapshot.services).sort(), ["bridge", "cortex", "ingest", "router"]);
  for (const key of ["bridge", "router"]) {
    const ep = snapshot.services[key];
    const allowed = ep.detail === undefined
      ? ["last_ok_at", "latency_ms", "local_ok", "restarts_24h", "status", "tunnel_ok"]
      : ["detail", "last_ok_at", "latency_ms", "local_ok", "restarts_24h", "status", "tunnel_ok"];
    assert.deepEqual(Object.keys(ep).sort(), allowed, `${key} keys mismatch`);
    assert.ok(["up", "degraded", "down"].includes(ep.status));
    assert.equal(typeof ep.local_ok, "boolean");
    assert.ok(ep.tunnel_ok === null || typeof ep.tunnel_ok === "boolean");
    assert.ok(ep.latency_ms === null || (typeof ep.latency_ms === "number" && ep.latency_ms >= 0 && ep.latency_ms <= 600_000));
    assert.ok(Number.isInteger(ep.restarts_24h) && ep.restarts_24h >= 0 && ep.restarts_24h <= 100_000);
    assertIsoOrNull(ep.last_ok_at, `${key}.last_ok_at`);
    if (ep.detail !== undefined) assertCleanText(ep.detail, `${key}.detail`, 0, 200);
  }

  const c = snapshot.services.cortex;
  assert.deepEqual(Object.keys(c).sort(), [
    "chains_valid", "engrams_kept", "engrams_saved", "engrams_total", "last_verified_at", "reading_off", "status", "writing_off",
  ]);
  assert.ok(["up", "degraded", "down"].includes(c.status));
  assert.equal(typeof c.chains_valid, "boolean");
  for (const k of ["engrams_total", "engrams_kept", "engrams_saved"]) {
    assert.ok(Number.isInteger(c[k]) && c[k] >= 0 && c[k] <= 1e12, `cortex.${k}`);
  }
  assert.equal(typeof c.reading_off, "boolean");
  assert.equal(typeof c.writing_off, "boolean");
  assertIsoOrNull(c.last_verified_at, "cortex.last_verified_at");

  const ing = snapshot.services.ingest;
  assert.deepEqual(Object.keys(ing).sort(), [
    "accuracy_ok", "by_source", "files_tracked", "last_exit_code", "last_run_at", "parse_errors_24h", "status", "subagents_tracked",
  ]);
  assert.ok(["up", "degraded", "down"].includes(ing.status));
  assertIsoOrNull(ing.last_run_at, "ingest.last_run_at");
  assert.ok(ing.last_exit_code === null || (Number.isInteger(ing.last_exit_code) && ing.last_exit_code >= -0x8000_0000 && ing.last_exit_code <= 0xffff_ffff));
  for (const k of ["files_tracked", "subagents_tracked", "parse_errors_24h"]) {
    assert.ok(Number.isInteger(ing[k]) && ing[k] >= 0 && ing[k] <= 1e12, `ingest.${k}`);
  }
  assert.equal(typeof ing.accuracy_ok, "boolean");
  assert.ok(ing.by_source && typeof ing.by_source === "object" && !Array.isArray(ing.by_source));
  const entries = Object.entries(ing.by_source);
  assert.ok(entries.length <= 12, `by_source has ${entries.length} keys (> 12)`);
  for (const [k, v] of entries) {
    assert.ok(SOURCE_RE.test(k), `invalid by_source key: ${k}`);
    assertCleanText(k, `by_source.${k}`, 1, 32);
    assert.ok(Number.isInteger(v) && v >= 0 && v <= 1e12);
  }

  assert.ok(Array.isArray(snapshot.incidents) && snapshot.incidents.length <= 20);
  for (const inc of snapshot.incidents) {
    assert.deepEqual(Object.keys(inc).sort(), ["id", "message", "resolved_at", "service", "severity", "started_at", "state"]);
    assertCleanText(inc.id, "incident.id", 1, 64);
    assert.ok(["bridge", "router", "cortex", "ingest", "pc"].includes(inc.service));
    assert.ok(["warning", "critical"].includes(inc.severity));
    assert.ok(["open", "recovered"].includes(inc.state));
    assertCleanText(inc.message, "incident.message", 1, 200);
    assertIsoOrNull(inc.started_at, "incident.started_at");
    assert.ok(inc.started_at !== null);
    assertIsoOrNull(inc.resolved_at, "incident.resolved_at");
  }
}

describe("Astral Telemetry Watchdog", () => {
  it("matches live Memoria Worker contract, handles outage/recovery/throttle/degraded/267009, and locks by PID", async () => {
    const dir = mkdtempSync(join(tmpdir(), "astral-watchdog-test-"));
    try {
      let bridgeUp = true;
      let routerUp = true;
      let bridgeTunnelUp = true;
      const toasts = [];
      const restarts = [];
      const pushed = [];

      const baseOpts = (nowMs, extra = {}) => ({
        nowMs,
        stateDir: dir,
        node: "test-node",
        restartCooldownMs: 0,
        envCfg: {
          MEMORIA_WORKER_URL: "https://memoria.example",
          ASTRAL_TELEMETRY_TOKEN: "tok_test_123",
        },
        bridgeEnv: { ASTRAL_BRIDGE_PUBLIC_HOST: "bridge.example" },
        routerEnv: {},
        sleep: async () => {},
        httpProbe: async (url) => {
          if (url.includes("bridge.example")) {
            return bridgeTunnelUp ? { up: true, latency_ms: 14 } : { up: false, latency_ms: 0, reason: "HTTP 530" };
          }
          if (url.includes("8788")) {
            return bridgeUp
              ? { up: true, latency_ms: 8, body: { name: "astral-bridge", router_proxy: { router_connected: true, cortex_connected: true } } }
              : { up: false, latency_ms: 0, reason: "ECONNREFUSED" };
          }
          return routerUp ? { up: true, latency_ms: 6, body: { name: "astral-router" } } : { up: false, latency_ms: 0, reason: "ECONNREFUSED" };
        },
        runCortex: (cmd) => {
          if (cmd[0] === "status") return { counts: { total: 42 }, reading_off: false, writing_off: true };
          if (cmd[0] === "maintain") {
            return {
              db_bytes: 1_048_576,
              wal_bytes: 4096,
              wal_checkpointed: false,
              quick_check: { ok: true, detail: "ok" },
              artifact_count: 3,
            };
          }
          return {
            accuracy_ok: true,
            chains_valid: true,
            engrams_total: 42,
            engrams_kept: 2,
            engrams_saved: 40,
            files_tracked: 5,
            subagents_tracked: 2,
            untracked_files: 0,
            stale_cursors: 0,
            parse_errors_24h: 0,
            by_source: {
              ...Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`Source_${i}`, 100 - i])),
              abc123def456ghi789jkl012: 999,
            },
            issues: [],
          };
        },
        inspectTask: () => ({ state: "Ready", last_result: 0, last_run: new Date(nowMs - 60_000).toISOString() }),
        restartTask: (name) => { restarts.push(name); },
        sendToast: (title, body) => { toasts.push({ title, body }); },
        postJson: async (url, body, headers) => {
          pushed.push({ url, body, headers });
          return true;
        },
        ...extra,
      });

      const t0 = Date.parse("2026-12-28T12:00:00Z");

      // 1. Healthy baseline with >12 uppercase/underscore by_source keys normalized to <=12 valid keys
      const p1 = await runWatchdogPass(baseOpts(t0));
      assertValidSnapshot(p1.snapshot);
      assert.equal(p1.snapshot.overall, "healthy");
      assert.equal(p1.snapshot.services.bridge.status, "up");
      assert.equal(p1.snapshot.services.bridge.local_ok, true);
      assert.equal(p1.snapshot.services.bridge.tunnel_ok, true);
      assert.equal(p1.snapshot.services.bridge.last_ok_at, new Date(t0).toISOString());
      assert.equal(p1.snapshot.services.router.tunnel_ok, null);
      assert.equal(p1.snapshot.services.cortex.reading_off, false);
      assert.equal(p1.snapshot.services.cortex.writing_off, true);
      assert.equal(p1.snapshot.services.cortex.last_verified_at, new Date(t0).toISOString());
      assert.equal(p1.snapshot.services.ingest.subagents_tracked, 2);
      assert.equal(p1.snapshot.services.ingest.last_exit_code, 0);
      assert.equal(Object.keys(p1.snapshot.services.ingest.by_source).length, 12);
      assert.equal(p1.snapshot.services.ingest.by_source["source-0"], 100);
      assert.equal(p1.snapshot.services.ingest.by_source["abc123def456ghi789jkl012"], undefined);
      assert.equal(toasts.length, 0);
      assert.equal(restarts.length, 0);
      assert.equal(pushed.length, 1);

      // 2. First bridge failure (consecutive_fails = 1 -> no restart or outage alert yet)
      bridgeUp = false;
      const pFail1 = await runWatchdogPass(baseOpts(t0 + 60_000));
      assertValidSnapshot(pFail1.snapshot);
      assert.equal(pFail1.snapshot.overall, "degraded");
      assert.equal(pFail1.snapshot.services.bridge.local_ok, false);
      assert.ok(pFail1.snapshot.services.bridge.detail);
      assert.equal(toasts.length, 0);
      assert.equal(restarts.length, 0);

      // 3. Second consecutive bridge failure -> 1 outage alert + 1 auto-restart
      const pFail2 = await runWatchdogPass(baseOpts(t0 + 120_000));
      assertValidSnapshot(pFail2.snapshot);
      assert.equal(toasts.length, 1);
      assert.match(toasts[0].title, /bridge: DOWN/i);
      assert.equal(restarts.length, 1);
      assert.equal(pFail2.snapshot.services.bridge.restarts_24h, 1);
      assert.ok(pFail2.snapshot.incidents.some((i) => i.service === "bridge" && i.state === "open" && i.severity === "critical"));

      // 4. Continued outage -> NO duplicate outage toast, restarts capped at 5/hr
      let pLoop;
      for (let i = 3; i <= 9; i++) {
        pLoop = await runWatchdogPass(baseOpts(t0 + i * 60_000));
        assertValidSnapshot(pLoop.snapshot);
      }
      assert.equal(toasts.length, 1, "Must NOT spam outage alerts while service remains down");
      assert.equal(restarts.length, 5, "Auto-restarts must throttle at max 5/hour");
      assert.equal(pLoop.snapshot.services.bridge.restarts_24h, 5);

      // 5. Both bridge and router down -> overall is "outage"
      routerUp = false;
      const pOutage = await runWatchdogPass(baseOpts(t0 + 10 * 60_000));
      assertValidSnapshot(pOutage.snapshot);
      assert.equal(pOutage.snapshot.overall, "outage");

      // 6. Both recover -> bridge open incidents flip to "recovered" with resolved_at
      bridgeUp = true;
      routerUp = true;
      const pRec = await runWatchdogPass(baseOpts(t0 + 11 * 60_000));
      assertValidSnapshot(pRec.snapshot);
      assert.equal(pRec.snapshot.overall, "healthy");
      assert.equal(toasts.length, 2);
      assert.match(toasts[1].title, /bridge: UP/i);
      const bridgeOpen = pRec.snapshot.incidents.filter((i) => i.service === "bridge" && i.state === "open");
      assert.equal(bridgeOpen.length, 0);
      assert.ok(pRec.snapshot.incidents.some((i) => i.service === "bridge" && i.state === "recovered" && i.resolved_at === new Date(t0 + 11 * 60_000).toISOString()));

      // 7. Local up + tunnel down -> status "degraded", local_ok true, tunnel_ok false
      bridgeTunnelUp = false;
      const pDeg = await runWatchdogPass(baseOpts(t0 + 12 * 60_000));
      assertValidSnapshot(pDeg.snapshot);
      assert.equal(pDeg.snapshot.services.bridge.status, "degraded");
      assert.equal(pDeg.snapshot.services.bridge.local_ok, true);
      assert.equal(pDeg.snapshot.services.bridge.tunnel_ok, false);
      assert.equal(pDeg.snapshot.overall, "degraded");
      bridgeTunnelUp = true;

      // 8. Verify persisted telemetry-latest.json passes full schema & contains zero paths/secrets
      const latestRaw = readFileSync(join(dir, "telemetry-latest.json"), "utf8");
      assert.ok(!/[A-Za-z]:\\Users\\/i.test(latestRaw), "Telemetry must not contain local Windows user paths");
      assert.ok(!/tok_test_123/.test(latestRaw), "Telemetry must not contain auth tokens");
      const latest = JSON.parse(latestRaw);
      assertValidSnapshot(latest);

      // 9. Windows SCHED_S_TASK_RUNNING (267009) must NOT trigger a false ingest restart
      const restartsBefore = restarts.length;
      const runningPass = await runWatchdogPass({
        ...baseOpts(t0 + 13 * 60_000),
        inspectTask: () => ({ state: "Running", last_result: 267009, last_run: new Date(t0 + 13 * 60_000).toISOString() }),
      });
      assertValidSnapshot(runningPass.snapshot);
      assert.equal(runningPass.snapshot.services.ingest.status, "up");
      assert.equal(restarts.length, restartsBefore, "Must not restart a currently running ingest task (267009)");

      // 10. Caps incidents at 20 and stays <= 16 KB even with 25 oversized dirty legacy incidents
      const stateFile = join(dir, "watchdog-state.json");
      const state = JSON.parse(readFileSync(stateFile, "utf8"));
      state.incidents = Array.from({ length: 25 }, (_, i) => ({
        at: new Date(t0 + i * 1000).toISOString(),
        service: "pc",
        severity: "warn",
        message: `err ${i} C:\\Users\\example\\secret.txt /home/example/.env example@example.com sk-proj-1234567890abcdef123456\nline2 ` + "x".repeat(400),
      }));
      writeFileSync(stateFile, JSON.stringify(state));
      const pCap = await runWatchdogPass(baseOpts(t0 + 14 * 60_000));
      assertValidSnapshot(pCap.snapshot);
      assert.equal(pCap.snapshot.incidents.length, 20);

      // 11. Lock stays held while PID is alive, and cleans up immediately when PID is dead
      const lockPath = join(dir, "test-daemon.lock");
      assert.equal(acquireWatchdogLock(lockPath), true);
      assert.equal(acquireWatchdogLock(lockPath), false, "Live PID lock must not be stolen");
      releaseWatchdogLock(lockPath);
      assert.equal(acquireWatchdogLock(lockPath), true);
      releaseWatchdogLock(lockPath);

      // 12. Local extended diagnostics written separately without bloating Memoria 1.0.0 snapshot
      const localDiag = JSON.parse(readFileSync(join(dir, "telemetry-local.json"), "utf8"));
      assert.equal(localDiag.cortex_db.quick_check_ok, true);
      assert.equal(localDiag.cortex_db.artifact_count, 3);
      assert.equal(localDiag.bridge_router_proxy.router_connected, true);
      assert.equal(localDiag.latency_stats.bridge.p50_ms, 8);
      assert.equal(localDiag.latency_stats.router.p95_ms, 6);

      // 13. Dead-PID stale lock recovery (plain PID and JSON) + failed quick_check raises critical cortex incident
      const deadLock = join(dir, ".append.lock");
      writeFileSync(deadLock, JSON.stringify({ pid: 999999 }), "utf8");
      assert.equal(recoverStaleLock(deadLock), true);
      const pBadDb = await runWatchdogPass({
        ...baseOpts(t0 + 15 * 60_000),
        forceMaintenance: true,
        runCortex: (cmd) => {
          if (cmd[0] === "maintain") return { db_bytes: 100, wal_bytes: 50, quick_check: { ok: false, detail: "corrupt" }, artifact_count: 0 };
          if (cmd[0] === "status") return { counts: { total: 42 }, reading_off: false, writing_off: false };
          return { accuracy_ok: true, chains_valid: true, engrams_total: 42, engrams_kept: 2, engrams_saved: 40, files_tracked: 5, subagents_tracked: 2, parse_errors_24h: 0, by_source: {}, issues: [] };
        },
      });
      assertValidSnapshot(pBadDb.snapshot);
      assert.equal(pBadDb.snapshot.services.cortex.status, "down");
      assert.ok(pBadDb.snapshot.incidents.some((i) => i.service === "cortex" && i.severity === "critical"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sanitizes backslashes, paths, emails, tokens, and newlines to plain text", () => {
    const dirty = [
      "fail at D:\\Users\\example\\file.txt",
      "unc \\\\server\\share\\x",
      "unix /home/example/.env ~/key",
      "deep foo/bar/baz/qux",
      "mail user@example.com",
      "tok sk-proj-1234567890abcdefghij ghp_1234567890abcdefghij token=supersecret",
      "url https://u:p@host.local/a?sig=xyz",
      "line1\nline2\r\nline3",
    ].join(" ");
    const clean = sanitizeMessage(dirty, 200);
    assertCleanText(clean, "sanitizeMessage", 1, 200);
    assert.ok(!clean.includes("\\"));
    assert.ok(!clean.includes("\n"));
    assert.ok(!clean.includes("@"));
    assert.ok(!clean.includes("supersecret"));
    assert.ok(!clean.includes("example"));
  });

  it("writes, reads, and validates watchdog heartbeat freshness", () => {
    const dir = mkdtempSync(join(tmpdir(), "astral-watchdog-hb-"));
    try {
      const hbPath = join(dir, "watchdog.heartbeat");
      assert.equal(readHeartbeat(hbPath), null);
      assert.equal(isHeartbeatFresh(null), false);

      const nowMs = Date.parse("2026-12-30T10:00:00Z");
      const written = writeHeartbeat(hbPath, {
        pid: 4242,
        ts: nowMs,
        rss_mb: 31.2,
        interval_sec: 60,
        last_ingest_ts: nowMs - 60_000,
        last_maintain_ts: nowMs - 3_600_000,
      });
      assert.equal(written.pid, 4242);
      assert.equal(written.iso, "2026-12-30T10:00:00.000Z");

      const readBack = readHeartbeat(hbPath);
      assert.deepEqual(Object.keys(readBack).sort(), [
        "interval_sec",
        "iso",
        "last_ingest_ts",
        "last_maintain_ts",
        "pid",
        "rss_mb",
        "ts",
      ]);
      assert.equal(isHeartbeatFresh(readBack, HEARTBEAT_MAX_AGE_MS, nowMs + 120_000), true);
      assert.equal(isHeartbeatFresh(readBack, HEARTBEAT_MAX_AGE_MS, nowMs + HEARTBEAT_MAX_AGE_MS + 1000), false);

      writeFileSync(hbPath, "{broken json", "utf8");
      assert.equal(readHeartbeat(hbPath), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("owns 15-min ingest + daily maintain schedulers without 60s incident storms", async () => {
    const dir = mkdtempSync(join(tmpdir(), "astral-watchdog-sched-"));
    try {
      let ingestCalls = 0;
      let maintainCalls = 0;
      let shouldFailIngest = false;
      const restarts = [];
      const hbPath = join(dir, "watchdog.heartbeat");
      const base = (nowMs, extra = {}) => ({
        nowMs,
        stateDir: dir,
        node: "test-node",
        ownedIngest: true,
        heartbeatPath: hbPath,
        intervalSec: 60,
        envCfg: {},
        bridgeEnv: {},
        routerEnv: {},
        sleep: async () => {},
        httpProbe: async (url) => url.includes("8788")
          ? { up: true, latency_ms: 5, body: { name: "astral-bridge" } }
          : { up: true, latency_ms: 4, body: { name: "astral-router" } },
        runCortex: (cmd) => {
          if (cmd[0] === "status") return { counts: { total: 10 }, reading_off: false, writing_off: false };
          if (cmd[0] === "maintain") {
            maintainCalls++;
            return { db_bytes: 1000, wal_bytes: 100, quick_check: { ok: true }, artifact_count: 1 };
          }
          return { accuracy_ok: true, chains_valid: true, engrams_total: 10, engrams_kept: 1, engrams_saved: 9, files_tracked: 2, subagents_tracked: 1, parse_errors_24h: 0, by_source: {}, issues: [] };
        },
        runIngestCycle: async ({ nowMs: ts }) => {
          ingestCalls++;
          if (shouldFailIngest) {
            return { ok: false, exit_code: 1, duration_ms: 50, last_run_ms: ts, last_run_at: new Date(ts).toISOString(), steps: { ingest_watch: 1 }, error: "boom" };
          }
          return { ok: true, exit_code: 0, duration_ms: 120, last_run_ms: ts, last_run_at: new Date(ts).toISOString(), steps: { ingest_watch: 0, digest: 0 } };
        },
        restartTask: (name) => restarts.push(name),
        sendToast: () => {},
        postJson: async () => true,
        ...extra,
      });

      const t0 = Date.parse("2026-12-30T10:00:00Z");

      // First pass runs ingest + maintain + writes heartbeat
      const r1 = await runWatchdogPass(base(t0));
      assertValidSnapshot(r1.snapshot);
      assert.equal(ingestCalls, 1);
      assert.equal(maintainCalls, 1);
      assert.equal(r1.snapshot.services.ingest.status, "up");
      assert.equal(r1.snapshot.services.ingest.last_exit_code, 0);
      assert.equal(restarts.length, 0);
      const hb1 = readHeartbeat(hbPath);
      assert.equal(hb1.last_ingest_ts, t0);
      assert.equal(hb1.last_maintain_ts, t0);

      // 5 minutes later: neither ingest nor maintain re-runs
      const r2 = await runWatchdogPass(base(t0 + 5 * 60_000));
      assertValidSnapshot(r2.snapshot);
      assert.equal(ingestCalls, 1);
      assert.equal(maintainCalls, 1);

      // 15 minutes later with failing ingest: 1 incident recorded, NOT restarted via legacy task
      shouldFailIngest = true;
      const r3 = await runWatchdogPass(base(t0 + INGEST_INTERVAL_MS));
      assertValidSnapshot(r3.snapshot);
      assert.equal(ingestCalls, 2);
      assert.equal(maintainCalls, 1);
      assert.equal(r3.snapshot.services.ingest.status, "degraded");
      assert.equal(r3.snapshot.incidents.filter((i) => i.service === "ingest" && i.state === "open").length, 1);
      assert.equal(restarts.length, 0);

      // Forced second failure right after must NOT duplicate open incidents
      const r4 = await runWatchdogPass(base(t0 + INGEST_INTERVAL_MS + 60_000, { forceIngest: true }));
      assertValidSnapshot(r4.snapshot);
      assert.equal(r4.snapshot.incidents.filter((i) => i.service === "ingest" && i.state === "open").length, 1);

      // Recovery resolves open ingest incidents + daily maintain runs at +24h
      shouldFailIngest = false;
      const r5 = await runWatchdogPass(base(t0 + MAINTENANCE_INTERVAL_MS));
      assertValidSnapshot(r5.snapshot);
      assert.equal(maintainCalls, 2);
      assert.equal(r5.snapshot.services.ingest.status, "up");
      assert.equal(r5.snapshot.incidents.filter((i) => i.service === "ingest" && i.state === "open").length, 0);
      assert.equal(restarts.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats ingest-watch lock_busy as benign and backs off failed maintain attempts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "astral-watchdog-backoff-"));
    try {
      const cliDir = join(dir, "cortex", "dist", "src");
      mkdirSync(cliDir, { recursive: true });
      writeFileSync(join(cliDir, "cli.js"), "", "utf8");

      const calls = [];
      const res = await defaultRunIngestCycle({
        astralRoot: dir,
        runner: async (_cmd, args) => {
          calls.push(args[1]);
          return { ok: false, exit_code: 2, stdout: JSON.stringify({ lock_busy: true }), stderr: "" };
        },
      });
      assert.equal(res.ok, true);
      assert.equal(res.exit_code, 0);
      assert.equal(res.steps.ingest_watch, "lock_busy");
      assert.deepEqual(calls, ["ingest-watch"]);

      let maintainCalls = 0;
      const base = (nowMs) => ({
        nowMs,
        stateDir: dir,
        node: "test-node",
        ownedIngest: true,
        envCfg: {},
        bridgeEnv: {},
        routerEnv: {},
        sleep: async () => {},
        httpProbe: async (url) => url.includes("8788")
          ? { up: true, latency_ms: 5, body: { name: "astral-bridge" } }
          : { up: true, latency_ms: 4, body: { name: "astral-router" } },
        runCortex: (cmd) => {
          if (cmd[0] === "status") return { counts: { total: 1 }, reading_off: false, writing_off: false };
          if (cmd[0] === "maintain") {
            maintainCalls++;
            return null;
          }
          return { accuracy_ok: true, chains_valid: true, engrams_total: 1, engrams_kept: 0, engrams_saved: 1, files_tracked: 1, subagents_tracked: 0, parse_errors_24h: 0, by_source: {}, issues: [] };
        },
        restartTask: () => {},
        sendToast: () => {},
        postJson: async () => true,
      });

      const t0 = Date.parse("2026-12-30T11:00:00Z");
      await runWatchdogPass(base(t0));
      assert.equal(maintainCalls, 1);

      // 1 min later: must NOT retry persistently failing maintain
      await runWatchdogPass(base(t0 + 60_000));
      assert.equal(maintainCalls, 1);

      // 15 min later: retries after backoff window
      await runWatchdogPass(base(t0 + INGEST_INTERVAL_MS));
      assert.equal(maintainCalls, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
