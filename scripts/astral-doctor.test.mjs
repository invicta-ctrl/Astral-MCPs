import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const doctorScript = path.join(scriptDir, 'astral-doctor.ps1');

function runDoctor(extraArgs = []) {
  return execFileSync(
    'powershell',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', doctorScript, ...extraArgs],
    { encoding: 'utf8', timeout: 60000, windowsHide: true },
  );
}

test('astral-doctor.ps1 -Json returns valid report with all 6 sections and exit 0', () => {
  const stdout = runDoctor(['-Json']);
  const report = JSON.parse(stdout);

  assert.equal(report.ok, true);
  assert.ok(report.verdict === 'HEALTHY' || report.verdict === 'DEGRADED', `unexpected verdict: ${report.verdict}`);
  assert.equal(report.root_git_exists, false);
  assert.equal(Array.isArray(report.critical_failures), true);
  assert.equal(report.critical_failures.length, 0);

  // 1. All 6 sibling repos
  assert.equal(Array.isArray(report.repos), true);
  const repoNames = report.repos.map((r) => r.name).sort();
  assert.deepEqual(repoNames, ['bridge', 'contracts', 'cortex', 'mcps', 'memoria', 'router']);
  for (const repo of report.repos) {
    assert.equal(repo.exists, true, `missing repo ${repo.name}`);
    assert.equal(repo.is_git, true, `repo ${repo.name} not a git repo`);
  }

  // 2. Windows Scheduled Tasks
  assert.equal(Array.isArray(report.scheduled_tasks), true);
  const taskNames = report.scheduled_tasks.map((t) => t.name).sort();
  assert.deepEqual(taskNames, [
    'Astral Bridge',
    'Astral Router',
    'Astral Telemetry Watchdog',
    'Astral Watchdog Heartbeat Guard',
  ]);

  // 3. Single cloudflared tunnel
  assert.equal(typeof report.cloudflared, 'object');
  assert.equal(typeof report.cloudflared.astral_count, 'number');
  assert.ok(Array.isArray(report.cloudflared.astral_pids));
  assert.ok(report.cloudflared.astral_count >= 1, 'expected at least 1 Astral cloudflared tunnel');

  // 4. Local HTTP health (Router + Bridge -> HTTP 200)
  assert.equal(report.http_health.router_health.status_code, 200);
  assert.equal(report.http_health.router_health.ok, true);
  assert.equal(report.http_health.bridge_health.status_code, 200);
  assert.equal(report.http_health.bridge_health.ok, true);

  // 5. Cortex SHA-256 chain integrity
  assert.equal(report.cortex_audit.available, true);
  assert.equal(report.cortex_audit.chains_valid, true);
  assert.equal(typeof report.cortex_audit.accuracy_ok, 'boolean');
  assert.equal(typeof report.cortex_audit.issues_count, 'number');

  // 6. ai-sessions/ disk & runtime health
  assert.equal(report.ai_sessions.ai_sessions_git_exists, false);
  assert.equal(typeof report.ai_sessions.free_gb, 'number');
  assert.ok(report.ai_sessions.free_gb > 0);
  assert.equal(report.ai_sessions.watchdog_heartbeat.exists, true);
  assert.equal(report.ai_sessions.watchdog_heartbeat.fresh, true);
  assert.equal(typeof report.ai_sessions.handoff_pack.bytes, 'number');
  assert.equal(report.ai_sessions.telemetry_latest.exists, true);
});

test('astral-doctor.ps1 human-readable output and -Fix advisory mode exit 0', () => {
  const out = runDoctor(['-Fix']);
  assert.match(out, /=== Astral Doctor ===/);
  assert.match(out, /1\. Sibling Repos/);
  assert.match(out, /2\. Scheduled Tasks/);
  assert.match(out, /3\. Cloudflared Tunnel/);
  assert.match(out, /4\. Local HTTP Health/);
  assert.match(out, /5\. Cortex SHA-256 Chain Audit/);
  assert.match(out, /6\. ai-sessions\/ Disk & Runtime/);
  assert.match(out, /Remediation/);
  assert.match(out, /VERDICT: (HEALTHY|DEGRADED)/);
});

test('astral-doctor.ps1 has zero hardcoded personal paths, emails, or secrets', () => {
  const src = fs.readFileSync(doctorScript, 'utf8');
  const personalPathRe = new RegExp('[A-Za-z]:\\\\Users\\\\(?!<user>|example|runner|test)[A-Za-z0-9._-]+', 'i');
  const emailRe = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
  const uuidRe = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
  const secretTokenRe = /\b(ghp_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|xoxb-[A-Za-z0-9-]+|AKIA[0-9A-Z]{16})\b/;
  const driveLiteralRe = /\b[C-Z]:\\Documents\\/i;

  assert.equal(personalPathRe.test(src), false, 'found hardcoded user profile path');
  assert.equal(driveLiteralRe.test(src), false, 'found hardcoded Documents path');
  assert.equal(emailRe.test(src), false, 'found hardcoded email address');
  assert.equal(uuidRe.test(src), false, 'found hardcoded UUID (e.g. tunnel UUID)');
  assert.equal(secretTokenRe.test(src), false, 'found potential secret token');
});
