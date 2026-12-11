// Offline smoke test: runs the Worker against a fake Instagram API and fake KV.
// Usage: npm test   (bundles src to dist/worker.mjs first)
import assert from "node:assert/strict";

const worker = (await import("../dist/worker.mjs")).default;

const SECRET = "x".repeat(40);
const store = new Map();
const env = {
  MCP_SECRET: SECRET,
  IG_ACCESS_TOKEN: "TEST_TOKEN",
  TOKENS: {
    get: async (k) => store.get(k) ?? null,
    put: async (k, v) => void store.set(k, v),
  },
};

const calls = [];
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url);
  const body = init.body ? Object.fromEntries(new URLSearchParams(init.body.toString())) : {};
  calls.push({ method: init.method ?? "GET", path: u.pathname, body, auth: init.headers?.Authorization });
  const ok = (o) => new Response(JSON.stringify(o), { status: 200 });
  const auth = init.headers?.Authorization ?? "";
  if (u.pathname.endsWith("/me")) {
    return auth === "Bearer TOKEN_TWO"
      ? ok({ user_id: "2001", username: "second_acct", account_type: "MEDIA_CREATOR" })
      : ok({ user_id: "1784", username: "tester", account_type: "BUSINESS" });
  }
  if (u.pathname.endsWith("/2001/media") && (init.method ?? "GET") === "POST") return ok({ id: `c${calls.length}` });
  if (u.pathname.endsWith("/2001/media_publish")) return ok({ id: "m99" });
  if (u.pathname.endsWith("/1784/media") && (init.method ?? "GET") === "POST") return ok({ id: `c${calls.length}` });
  if (u.pathname.endsWith("/1784/media")) return ok({ data: [{ id: "m1", caption: "hi" }] });
  if (u.pathname.endsWith("/1784/media_publish")) return ok({ id: "m99" });
  if (u.pathname.endsWith("/1784/content_publishing_limit")) return ok({ data: [{ quota_usage: 1, config: { quota_total: 100 } }] });
  if (u.pathname.endsWith("/refresh_access_token")) return ok({ access_token: "NEW_TOKEN", token_type: "bearer", expires_in: 5183944 });
  if (u.pathname.endsWith("/m99")) return ok({ id: "m99", permalink: "https://www.instagram.com/p/abc/" });
  if (/\/c\d+$/.test(u.pathname)) return ok({ id: "c", status_code: "FINISHED" });
  return new Response(JSON.stringify({ error: { message: "unexpected " + u.pathname } }), { status: 400 });
};

async function rpc(msg, path = `/mcp/${SECRET}`, headers = {}) {
  const res = await worker.fetch(
    new Request(`https://example.workers.dev${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(msg),
    }),
    env,
  );
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body };
}
const tool = async (name, args = {}) => (await rpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } })).body.result;

// Auth
assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, "/mcp/wrong")).status, 401);
assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, "/mcp")).status, 401);
assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, "/mcp", { Authorization: `Bearer ${SECRET}` })).status, 200);

// Handshake
const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
assert.equal(init.body.result.protocolVersion, "2025-06-18");
assert.equal((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
const names = list.body.result.tools.map((t) => t.name);
assert.deepEqual(names, ["list_accounts", "get_account", "list_recent_posts", "create_post_draft", "check_draft_status", "publish_draft", "get_publishing_limit", "get_token_status", "refresh_token"]);

// Tools
assert.match((await tool("get_account")).content[0].text, /tester/);
assert.match((await tool("list_recent_posts", { limit: 3 })).content[0].text, /m1/);

const bad = await tool("create_post_draft", { kind: "image", image_url: "http://insecure.jpg" });
assert.equal(bad.isError, true);
const tooManyTags = await tool("create_post_draft", { kind: "image", image_url: "https://a.b/x.jpg", caption: Array.from({ length: 31 }, (_, i) => `#t${i}`).join(" ") });
assert.equal(tooManyTags.isError, true);

const draft = JSON.parse((await tool("create_post_draft", { kind: "image", image_url: "https://a.b/x.jpg", caption: "Hello", alt_text: "a cat" })).content[0].text);
assert.ok(draft.container_id);
const imgCall = calls.findLast((c) => c.method === "POST" && c.path.endsWith("/media"));
assert.equal(imgCall.body.image_url, "https://a.b/x.jpg");
assert.equal(imgCall.body.alt_text, "a cat");
assert.equal(imgCall.auth, "Bearer TEST_TOKEN");

const carousel = JSON.parse((await tool("create_post_draft", { kind: "carousel", caption: "two", items: [{ image_url: "https://a.b/1.jpg" }, { video_url: "https://a.b/2.mp4" }] })).content[0].text);
assert.equal(carousel.children.length, 2);
const parent = calls.findLast((c) => c.method === "POST" && c.path.endsWith("/media"));
assert.equal(parent.body.media_type, "CAROUSEL");

const reel = await tool("create_post_draft", { kind: "reel", video_url: "https://a.b/r.mp4", caption: "reel", share_to_feed: false });
assert.ok(!reel.isError);
assert.equal(calls.findLast((c) => c.path.endsWith("/media")).body.share_to_feed, "false");

// Publishing is refused without explicit confirmation
const refused = await tool("publish_draft", { account: "tester", container_id: draft.container_id, confirmed_by_user: false });
assert.equal(refused.isError, true);
const noAccount = await tool("publish_draft", { container_id: draft.container_id, confirmed_by_user: true });
assert.equal(noAccount.isError, true);
assert.equal(calls.filter((c) => c.path.endsWith("/media_publish")).length, 0);
const pub = await tool("publish_draft", { account: "@tester", container_id: draft.container_id, confirmed_by_user: true });
assert.match(pub.content[0].text, /instagram\.com\/p\/abc/);

assert.match((await tool("get_publishing_limit")).content[0].text, /quota_usage/);

// Token refresh via cron, then new token is used
let waited;
await worker.scheduled({}, env, { waitUntil: (p) => (waited = p) });
await waited;
assert.match((await tool("get_token_status")).content[0].text, /expires_at/);
await tool("get_account");
assert.equal(calls.at(-1).auth, "Bearer NEW_TOKEN");

// A newly set IG_ACCESS_TOKEN secret wins over the old refreshed token
env.IG_ACCESS_TOKEN = "REPLACED_TOKEN";
await tool("get_account");
assert.equal(calls.at(-1).auth, "Bearer REPLACED_TOKEN");

// Second account: invisible until its secret exists, then chosen by name or number
assert.match((await tool("list_accounts")).content[0].text, /"account": 1/);
assert.doesNotMatch((await tool("list_accounts")).content[0].text, /second_acct/);
assert.equal((await tool("get_account", { account: "second_acct" })).isError, true);
env.IG_ACCESS_TOKEN_2 = "TOKEN_TWO";
const accts = JSON.parse((await tool("list_accounts")).content[0].text).accounts;
assert.deepEqual(accts.map((a) => [a.account, a.username, a.default]), [[1, "tester", true], [2, "second_acct", false]]);
assert.match((await tool("get_account", { account: "@Second_Acct" })).content[0].text, /second_acct/);
assert.equal(calls.at(-1).auth, "Bearer TOKEN_TWO");
assert.match((await tool("get_account")).content[0].text, /tester/); // default stays account 1
assert.equal(calls.at(-1).auth, "Bearer REPLACED_TOKEN");
const d2 = JSON.parse((await tool("create_post_draft", { account: "2", kind: "image", image_url: "https://a.b/y.jpg", caption: "two" })).content[0].text);
assert.equal(d2.username, "second_acct");
assert.ok(calls.findLast((c) => c.method === "POST").path.endsWith("/2001/media"));
const pub2 = JSON.parse((await tool("publish_draft", { account: "second_acct", container_id: d2.container_id, confirmed_by_user: true })).content[0].text);
assert.equal(pub2.username, "second_acct");
assert.ok(calls.some((c) => c.path.endsWith("/2001/media_publish") && c.auth === "Bearer TOKEN_TWO"));
// Cron refreshes both accounts
await worker.scheduled({}, env, { waitUntil: (p) => (waited = p) });
await waited;
const toks = JSON.parse((await tool("get_token_status")).content[0].text).tokens;
assert.equal(toks.length, 2);
assert.ok(store.has("ig_token") && store.has("ig_token_2"));

// Unknown method and tool
assert.equal((await rpc({ jsonrpc: "2.0", id: 5, method: "resources/list" })).body.error.code, -32601);
assert.equal((await tool("nope")).isError, true);

console.log("All smoke tests passed");
