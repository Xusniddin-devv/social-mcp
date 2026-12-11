// Instagram MCP server on Cloudflare Workers.
// Speaks MCP over Streamable HTTP in stateless mode: every POST carries one
// JSON-RPC message and gets a plain JSON reply. No sessions, no SSE stream.

import { Env, configuredAccounts, refreshToken } from "./instagram";
import { listTools, runTool } from "./tools";

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "instagram-mcp", title: "Instagram (own)", version: "0.2.0" };

type JsonRpcId = string | number | null;
interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: any;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function rpcError(id: JsonRpcId, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

// Compare in constant time so the secret can't be guessed byte by byte.
function safeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}

function authorized(req: Request, url: URL, env: Env): boolean {
  if (!env.MCP_SECRET || env.MCP_SECRET.length < 32) return false; // refuse to run unguarded
  const pathSecret = url.pathname.startsWith("/mcp/") ? url.pathname.slice(5) : "";
  const auth = req.headers.get("Authorization") ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  return safeEqual(pathSecret, env.MCP_SECRET) || safeEqual(bearer, env.MCP_SECRET);
}

async function handleMessage(env: Env, msg: JsonRpcRequest): Promise<object | null> {
  const id = msg.id ?? null;
  const isNotification = msg.id === undefined;

  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      const protocolVersion = SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[1];
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions:
            "Posts to the owner's Instagram accounts. Call list_accounts to see them; tools use account 1 unless you pass account. " +
            "Draft with create_post_draft, show the user the caption, media and account, " +
            "and call publish_draft only after they approve that exact post on that account.",
        },
      };
    }
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: listTools() } };
    case "tools/call": {
      const name = msg.params?.name;
      if (typeof name !== "string") return rpcError(id, -32602, "params.name is required");
      const result = await runTool(env, name, msg.params?.arguments);
      return { jsonrpc: "2.0", id, result };
    }
    default:
      if (isNotification) return null; // e.g. notifications/initialized
      return rpcError(id, -32601, `Method not found: ${msg.method}`);
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === "/" || url.pathname === "/health") {
      return new Response("ok", { headers: { "Content-Type": "text/plain" } });
    }
    if (url.pathname !== "/mcp" && !url.pathname.startsWith("/mcp/")) {
      return new Response("Not found", { status: 404 });
    }
    if (!authorized(req, url, env)) return new Response("Unauthorized", { status: 401 });

    // Stateless server: no server-to-client stream and no sessions to delete.
    if (req.method !== "POST") {
      return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json(rpcError(null, -32700, "Parse error"), 400);
    }

    const messages = Array.isArray(body) ? body : [body];
    const replies: object[] = [];
    for (const m of messages) {
      if (!m || typeof m !== "object" || (m as any).jsonrpc !== "2.0" || typeof (m as any).method !== "string") {
        // Responses from the client (we never ask it anything) or junk.
        if ((m as any)?.method === undefined && ((m as any)?.result !== undefined || (m as any)?.error !== undefined)) continue;
        replies.push(rpcError((m as any)?.id ?? null, -32600, "Invalid request"));
        continue;
      }
      const reply = await handleMessage(env, m as JsonRpcRequest);
      if (reply) replies.push(reply);
    }

    if (replies.length === 0) return new Response(null, { status: 202 });
    return json(Array.isArray(body) ? replies : replies[0]);
  },

  // Weekly cron (see wrangler.jsonc) keeps every account's 60 day token alive.
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        for (const acct of await configuredAccounts(env)) {
          await refreshToken(env, acct).then(
            (t) => console.log(`Instagram token ${acct.slot} refreshed, expires ${t.expires_at}`),
            (e) => console.error(`Instagram token ${acct.slot} refresh failed: ${e.message}`),
          );
        }
      })(),
    );
  },
};
