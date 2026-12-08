import "dotenv/config";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { stream } from "hono/streaming";
import type { ChatRequest } from "@mapcentia/gc2-agent-protocol";
import { verifyToken } from "./auth.js";
import { mcpExecutor, runAgentStream, type ExecuteFn } from "./chat.js";
import { READ_SKILL_TOOL, loadAgentDocs, resolveDocsRoot, skillReader } from "./docs.js";
import { FETCH_URL_TOOL, fetchOptionsFromEnv, urlFetcher } from "./fetch.js";
import { classifyTool, fetchUrlMode } from "./guardrails.js";
import { McpPool } from "./mcpPool.js";
import { createAdapterFromEnv } from "./provider.js";
import {
  SYSTEM_PROMPT,
  renderContextBlock,
  renderCoreRulesBlock,
  renderSkillCatalog,
} from "./prompt.js";

const PORT = Number(process.env["PORT"] ?? 8790);
const adapter = createAdapterFromEnv(process.env);
const pool = new McpPool();
setInterval(() => void pool.reap(), 60_000).unref();

// Knowledge bundled with the MCP server (core rules + skill guides), loaded
// once at boot for prompt-cache stability. Missing docs are a warning, not
// an error — the agent still works, just without the guides.
const docsRoot = resolveDocsRoot(process.env);
const docs = await loadAgentDocs(docsRoot);
const readSkill = skillReader(docs);
if (!docsRoot) {
  console.warn("[boot] MCP docs not found (set MCP_DOCS_PATH); running without core rules/skills");
} else if (!docs.coreRules) {
  console.warn(`[boot] no core rules found under ${docsRoot} (expected skills/gc2-rules/SKILL.md or AGENTS.md)`);
}

// Local outbound-HTTP tool (FETCH_URL_MODE=off removes it entirely).
const fetchEnabled = classifyTool(FETCH_URL_TOOL.name) !== "deny";
const fetchUrl = urlFetcher(fetchOptionsFromEnv(process.env));
const localTools = fetchEnabled ? [FETCH_URL_TOOL, READ_SKILL_TOOL] : [READ_SKILL_TOOL];

const staticSystemBlocks: string[] = [SYSTEM_PROMPT];
if (docs.coreRules) {
  staticSystemBlocks.push(renderCoreRulesBlock(docs.coreRules.body, docs.coreRules.source));
}
if (docs.skills.length > 0) staticSystemBlocks.push(renderSkillCatalog(docs.skills));

const app = new Hono();
app.use("/api/*", cors());

app.get("/api/health", (c) =>
  c.json({
    ok: true,
    provider: adapter.provider,
    model: adapter.model,
    sessions: pool.size(),
    docs: { coreRules: docs.coreRules?.source ?? null, skills: docs.skills.length },
  }),
);

const bearer = (auth: string | undefined): string | null => {
  if (!auth?.startsWith("Bearer ")) return null;
  const token = auth.slice("Bearer ".length).trim();
  return token.length > 0 ? token : null;
};

app.post("/api/chat", async (c) => {
  const token = bearer(c.req.header("authorization"));
  if (!token) return c.json({ error: "Missing Authorization: Bearer token" }, 401);

  let body: ChatRequest;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return c.json({ error: "Missing 'messages' array" }, 400);
  }

  if (!(await verifyToken(token))) {
    return c.json({ error: "Invalid or expired GC2 token" }, 401);
  }

  let session;
  try {
    session = await pool.acquire(token);
  } catch (err) {
    return c.json(
      { error: `MCP unavailable: ${err instanceof Error ? err.message : String(err)}` },
      503,
    );
  }

  const systemBlocks = [...staticSystemBlocks];
  if (body.context) systemBlocks.push(renderContextBlock(body.context));

  c.header("Content-Type", "application/x-ndjson; charset=utf-8");
  c.header("Cache-Control", "no-cache, no-transform");
  c.header("X-Accel-Buffering", "no");

  const mcpExec = mcpExecutor(session);
  const execute: ExecuteFn = (req) =>
    req.name === READ_SKILL_TOOL.name
      ? readSkill(req)
      : req.name === FETCH_URL_TOOL.name
        ? fetchUrl(req)
        : mcpExec(req);

  return stream(c, async (s) => {
    const events = runAgentStream({
      adapter,
      systemBlocks,
      tools: [...session.tools, ...localTools],
      messages: body.messages,
      resume: body.resume,
      execute,
    });
    try {
      for await (const ev of events) {
        await s.write(`${JSON.stringify(ev)}\n`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await s.write(`${JSON.stringify({ type: "error", error: message })}\n`);
    }
  });
});

serve({ fetch: app.fetch, port: PORT }, (info) => {
  console.log(`gc2-agent server on http://localhost:${info.port}`);
  console.log(`provider=${adapter.provider} model=${adapter.model}`);
  console.log(`mcp: ${process.env["MCP_COMMAND"] ?? "node"} ${process.env["MCP_ARGS"] ?? "(MCP_ARGS not set!)"}`);
  console.log(`fetchUrl: mode=${fetchUrlMode()}`);
  console.log(`docs: coreRules=${docs.coreRules?.source ?? "none"} skills=${docs.skills.length}`);
});
