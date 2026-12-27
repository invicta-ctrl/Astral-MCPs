#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { CortexEngine } from "./engine.js";
import { runStdioMcpServer } from "./mcp/server.js";
import { runStdioIpcServer } from "./ipc/server.js";
import type { SessionTurnInput } from "./types.js";

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  const engine = new CortexEngine();

  if (!cmd || cmd === "mcp") {
    await runStdioMcpServer(engine.policy);
    return;
  }

  if (cmd === "ipc") {
    await runStdioIpcServer(engine);
    return;
  }

  try {
    if (cmd === "status") {
      console.log(JSON.stringify({
        config: {
          homeDir: engine.config.homeDir,
          dbPath: engine.config.dbPath,
          routerMode: engine.config.routerMode,
        },
        reading_off: engine.index.getReadingOff(),
        writing_off: engine.index.getWritingOff(),
        counts: engine.index.getCounts(),
      }, null, 2));
      return;
    }

    if (cmd === "verify") {
      const results = engine.verifyChains();
      console.log(JSON.stringify({ all_valid: results.every((r) => r.valid), partitions: results }, null, 2));
      if (!results.every((r) => r.valid)) process.exitCode = 1;
      return;
    }

    if (cmd === "search") {
      const query = args.join(" ").trim();
      if (!query) throw new Error("Usage: cortex search <query>");
      const hits = engine.index.search({ query });
      console.log(JSON.stringify({ count: hits.length, hits }, null, 2));
      return;
    }

    if (cmd === "ingest") {
      const [platform, archivePath, projectSlug] = args;
      if (!platform || !archivePath || !["chatgpt", "claude", "gemini"].includes(platform)) {
        throw new Error("Usage: cortex ingest <chatgpt|claude|gemini> <archivePath> [projectSlug]");
      }
      const report = await engine.ingest(archivePath, platform as "chatgpt" | "claude" | "gemini", projectSlug ?? null);
      console.log(JSON.stringify({
        platform: report.platform,
        archive_type: report.archive_type,
        ingested: report.ingested.length,
        secrets_scrubbed: report.secrets_scrubbed,
        by_role: report.by_role,
      }, null, 2));
      return;
    }

    if (cmd === "ingest-hook") {
      // Usage: cortex ingest-hook --source <claude|antigravity|router> [--session <id>] [--project <slug>] [--file <path>]
      let source = "router";
      let sessionId = `sess_${Date.now()}`;
      let projectSlug: string | null = null;
      let filePath: string | null = null;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--source" && args[i + 1]) source = args[++i];
        else if (args[i] === "--session" && args[i + 1]) sessionId = args[++i];
        else if (args[i] === "--project" && args[i + 1]) projectSlug = args[++i];
        else if (args[i] === "--file" && args[i + 1]) filePath = args[++i];
      }
      const raw = filePath ? readFileSync(filePath, "utf8") : readFileSync(0, "utf8");
      const parsed = JSON.parse(raw) as { session_id?: string; project_slug?: string; turns?: SessionTurnInput[] } | SessionTurnInput[];
      const turns = Array.isArray(parsed) ? parsed : (parsed.turns ?? []);
      const finalSession = (!Array.isArray(parsed) && parsed.session_id) ? parsed.session_id : sessionId;
      const finalProject = (!Array.isArray(parsed) && parsed.project_slug) ? parsed.project_slug : projectSlug;
      const res = engine.ingestSession({
        session_id: finalSession,
        source_app: source,
        project_slug: finalProject,
        turns,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    throw new Error(`Unknown command: ${cmd}. Supported: mcp, ipc, status, verify, search, ingest, ingest-hook`);
  } finally {
    engine.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
