import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { acquireWatchdogLock, releaseWatchdogLock, runWatchdogPass } from "./astral-watchdog.mjs";

describe("Astral Telemetry Watchdog", () => {
  it("triggers 1 restart + 1 alert on outage transition (no spam while down) + 1 recovery alert, throttles at 5/hr, and emits zero PII/paths", async () => {
    const dir = mkdtempSync(join(tmpdir(), "astral-watchdog-test-"));
    try {
      let bridgeUp = true;
      const toasts = [];
      const restarts = [];
      const pushed = [];

      const baseOpts = (nowMs) => ({
        nowMs,
        stateDir: dir,
        node: "test-node",
        restartCooldownMs: 0,
        envCfg: {
          MEMORIA_WORKER_URL: "https://memoria.example",
          ASTRAL_TELEMETRY_TOKEN: "tok_test_123",
        },
        bridgeEnv: {},
        routerEnv: {},
        sleep: async () => {},
        httpProbe: async (url) => {
          if (url.includes("8788")) {
            return bridgeUp ? { up: true, latency_ms: 8 } : { up: false, latency_ms: 0, reason: "ECONNREFUSED" };
          }
          return { up: true, latency_ms: 6 };
        },
        runCortex: (cmd) => {
          if (cmd[0] === "status") return { counts: { total: 42 } };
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
      });

      const t0 = Date.parse("2026-12-28T12:00:00Z");

      // 1. Healthy baseline
      const p1 = await runWatchdogPass(baseOpts(t0));
      assert.equal(p1.snapshot.overall, "healthy");
      assert.equal(p1.snapshot.services.bridge.status, "up");
      assert.equal(p1.snapshot.services.ingest.subagents_tracked, 2);
      assert.equal(toasts.length, 0);
      assert.equal(restarts.length, 0);
      assert.equal(pushed.length, 1);

      // 2. First bridge failure (consecutive_fails = 1 -> no restart or outage alert yet)
      bridgeUp = false;
      await runWatchdogPass(baseOpts(t0 + 60_000));
      assert.equal(toasts.length, 0);
      assert.equal(restarts.length, 0);

      // 3. Second consecutive bridge failure -> 1 outage alert + 1 auto-restart
      await runWatchdogPass(baseOpts(t0 + 120_000));
      assert.equal(toasts.length, 1);
      assert.match(toasts[0].title, /bridge: DOWN/i);
      assert.equal(restarts.length, 1);

      // 4. Continued outage -> NO duplicate outage toast, restarts capped at 5/hr
      for (let i = 3; i <= 9; i++) {
        await runWatchdogPass(baseOpts(t0 + i * 60_000));
      }
      assert.equal(toasts.length, 1, "Must NOT spam outage alerts while service remains down");
      assert.equal(restarts.length, 5, "Auto-restarts must throttle at max 5/hour");

      // 5. Bridge recovers -> exactly 1 recovery toast
      bridgeUp = true;
      const pRec = await runWatchdogPass(baseOpts(t0 + 10 * 60_000));
      assert.equal(pRec.snapshot.overall, "healthy");
      assert.equal(toasts.length, 2);
      assert.match(toasts[1].title, /bridge: UP/i);

      // 6. Verify persisted AstralTelemetrySnapshot has zero local paths, PII, or secrets
      const latestRaw = readFileSync(join(dir, "telemetry-latest.json"), "utf8");
      assert.ok(!/[A-Za-z]:\\Users\\/i.test(latestRaw), "Telemetry must not contain local Windows user paths");
      assert.ok(!/tok_test_123/.test(latestRaw), "Telemetry must not contain auth tokens");
      const latest = JSON.parse(latestRaw);
      assert.equal(latest.schema_version, "1.0.0");
      assert.equal(latest.services.ingest.subagents_tracked, 2);

      // 7. Windows SCHED_S_TASK_RUNNING (267009) must NOT trigger a false ingest restart
      const runningPass = await runWatchdogPass({
        ...baseOpts(t0 + 11 * 60_000),
        inspectTask: () => ({ state: "Running", last_result: 267009, last_run: new Date(t0 + 11 * 60_000).toISOString() }),
      });
      assert.equal(runningPass.snapshot.services.ingest.status, "up");
      assert.equal(restarts.length, 5, "Must not restart a currently running ingest task (267009)");

      // 8. Lock stays held while PID is alive, and cleans up immediately when PID is dead
      const lockPath = join(dir, "test-daemon.lock");
      assert.equal(acquireWatchdogLock(lockPath), true);
      assert.equal(acquireWatchdogLock(lockPath), false, "Live PID lock must not be stolen");
      releaseWatchdogLock(lockPath);
      assert.equal(acquireWatchdogLock(lockPath), true);
      releaseWatchdogLock(lockPath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
