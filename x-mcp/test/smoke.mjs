// Offline smoke test: runs the Worker against a fake X API, a fake media host and fake KV.
// Usage: npm test   (bundles src to dist/ first)
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const worker = (await import("../dist/index.mjs")).default;

const SECRET = "s".repeat(40);
const store = new Map();
const env = {
  MCP_SECRET: SECRET,
  MAX_POST_LENGTH: "280",
  STORE: {
    get: async (k) => store.get(k) ?? null,
    put: async (k, v) => void store.set(k, v),
    delete: async (k) => void store.delete(k),
    list: async ({ prefix }) => ({ keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }),
  },
};

// ---------- fake network ----------
const calls = [];
let postN = 1000;
let failNextPost = 0;
let statusPolls = 0;
const ok = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });

globalThis.fetch = async (input, init = {}) => {
  const u = new URL(typeof input === "string" ? input : input.url);
  const method = init.method ?? "GET";
  const auth = init.headers?.Authorization;
  let json;
  if (typeof init.body === "string") json = JSON.parse(init.body);
  const form = init.body instanceof FormData ? init.body : undefined;
  const params = init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : undefined;
  calls.push({ method, host: u.host, path: u.pathname, query: Object.fromEntries(u.searchParams), auth, json, form, params, headers: init.headers });

  // media host
  if (u.host === "media.example") {
    if (u.pathname === "/a.png") return new Response(new Uint8Array(1000), { headers: { "Content-Type": "image/png" } });
    if (u.pathname === "/big.jpg") return new Response(new Uint8Array(6 * 1024 * 1024), { headers: { "Content-Type": "image/jpeg" } });
    if (u.pathname === "/v.mp4") return new Response(new Uint8Array(9 * 1024 * 1024), { headers: { "Content-Type": "video/mp4", "Content-Length": String(9 * 1024 * 1024) } });
    return new Response("nope", { status: 404 });
  }

  if (u.host === "api.x.com") {
    const p = u.pathname;
    if (p === "/2/oauth2/token") {
      if (params.grant_type === "authorization_code") return ok({ token_type: "bearer", expires_in: 7200, access_token: "AT1", refresh_token: "RT1", scope: "tweet.read tweet.write users.read media.write offline.access" });
      if (params.grant_type === "refresh_token" && params.refresh_token === "RT1") return ok({ token_type: "bearer", expires_in: 7200, access_token: "AT2", refresh_token: "RT2" });
      return ok({ error: "invalid_grant" }, 400);
    }
    if (p === "/2/users/me") return ok({ data: { id: "42", username: "tester", name: "Tester", public_metrics: { followers_count: 7 } } });
    if (p === "/2/users/42/tweets") return ok({ data: [{ id: "900", text: "old post" }, { id: "901", text: "older" }] });
    if (p === "/2/tweets" && method === "POST") {
      if (failNextPost > 0) { failNextPost--; return ok({ title: "Payment Required", detail: "Not enough credits" }, 402); }
      return ok({ data: { id: String(++postN), text: json.text } }, 201);
    }
    if (p.startsWith("/2/tweets/") && method === "DELETE") return ok({ data: { deleted: true } });
    if (p === "/2/media/upload" && method === "POST") return ok({ data: { id: "m" + calls.length, media_key: "3_x" } });
    if (p === "/2/media/upload/initialize") return ok({ data: { id: "v1", expires_after_secs: 86400 } });
    if (p === "/2/media/upload/v1/append") return ok({});
    if (p === "/2/media/upload/v1/finalize") return ok({ data: { id: "v1", processing_info: { state: "pending", check_after_secs: 0 } } });
    if (p === "/2/media/upload" && method === "GET") {
      statusPolls++;
      return ok({ data: { id: "v1", processing_info: statusPolls < 2 ? { state: "in_progress", check_after_secs: 0 } : { state: "succeeded" } } });
    }
    if (p === "/2/media/metadata") return ok({ data: { associated_metadata: true } });
  }
  return ok({ title: "unexpected " + u.href }, 400);
};

// ---------- helpers ----------
async function call(path, { method = "POST", body, headers = {} } = {}) {
  const res = await worker.fetch(
    new Request(`https://x-mcp.example.workers.dev${path}`, {
      method,
      redirect: "manual",
      headers: body ? { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers } : headers,
      body: body ? JSON.stringify(body) : undefined,
    }),
    env,
  );
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, body: json, headers: res.headers };
}
const rpc = (msg, path = `/mcp/${SECRET}`, headers) => call(path, { body: msg, headers });
const tool = async (name, args = {}) => (await rpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } })).body.result;
const out = (r) => JSON.parse(r.content[0].text);
const xcalls = (path, method = "POST") => calls.filter((c) => c.host === "api.x.com" && c.path === path && c.method === method);

// ---------- OAuth 1.0a signature, against X's documented example ----------
const { oauth1Header } = await import("../dist/auth.mjs");
const header = await oauth1Header(
  { consumerKey: "xvz1evFS4wEEPTGEFPHBog", consumerSecret: "kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw", token: "370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb", tokenSecret: "LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE" },
  "POST",
  "https://api.twitter.com/1.1/statuses/update.json?include_entities=true",
  { status: "Hello Ladies + Gentlemen, a signed OAuth request!" },
  { nonce: "kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg", timestamp: "1318622958" },
);
const sig = decodeURIComponent(header.match(/oauth_signature="([^"]+)"/)[1]);
assert.equal(sig, "hCtSmYh+iHYCEqBWrE7C7hYmtUk=", "OAuth 1.0a signature matches X's documented example");

// ---------- auth on the MCP endpoint ----------
assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, "/mcp/wrong")).status, 401);
assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, "/mcp")).status, 401);
assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, "/mcp", { Authorization: `Bearer ${SECRET}` })).status, 200);
assert.equal((await call("/mcp/" + SECRET, { method: "GET" })).status, 405);

const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
assert.equal(init.body.result.serverInfo.name, "x-mcp");
assert.equal((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
const names = (await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" })).body.result.tools.map((t) => t.name);
assert.deepEqual(names, ["get_account", "list_recent_posts", "create_post_draft", "get_draft", "list_drafts", "delete_draft", "publish_draft", "delete_post", "get_auth_status"]);

// ---------- not connected ----------
assert.equal(out(await tool("get_auth_status")).mode, "none");
const notConnected = await tool("get_account");
assert.equal(notConnected.isError, true);
assert.match(notConnected.content[0].text, /Not connected/);

// ---------- OAuth 1.0a mode ----------
Object.assign(env, { X_API_KEY: "ck", X_API_SECRET: "cs", X_ACCESS_TOKEN: "42-tok", X_ACCESS_TOKEN_SECRET: "ts" });
assert.equal(out(await tool("get_auth_status")).mode, "oauth1");
assert.equal(out(await tool("get_account")).username, "tester");
assert.match(calls.at(-1).auth, /^OAuth .*oauth_consumer_key="ck".*oauth_signature="[^"]+"/);
assert.match(calls.at(-1).auth, /oauth_token="42-tok"/);

const recent = out(await tool("list_recent_posts", { limit: 2 }));
assert.equal(recent.posts[0].url, "https://x.com/tester/status/900");
assert.equal(xcalls("/2/users/42/tweets", "GET").at(-1).query.max_results, "5");

// ---------- drafts: validation ----------
assert.equal((await tool("create_post_draft", { posts: [{ text: "a".repeat(281) }] })).isError, true);
assert.equal((await tool("create_post_draft", { posts: [{ text: "가".repeat(141) }] })).isError, true, "Hangul counts 2");
assert.ok(!(await tool("create_post_draft", { posts: [{ text: "Салом дунё ".repeat(25) }] })).isError, "Cyrillic counts 1 (275)");
assert.ok(!(await tool("create_post_draft", { posts: [{ text: "x".repeat(250) + " https://example.com/" + "y".repeat(100) }] })).isError, "links count 23");
assert.equal((await tool("create_post_draft", { posts: [{ text: "hi", images: [1, 2, 3, 4, 5].map((n) => ({ url: `https://media.example/${n}.png` })) }] })).isError, true);
assert.equal((await tool("create_post_draft", { posts: [{ text: "hi", images: [{ url: "http://insecure/a.png" }] }] })).isError, true);
assert.equal((await tool("create_post_draft", { posts: [{ text: "" }] })).isError, true);

// ---------- thread: draft, refuse, publish ----------
const before = calls.length;
const draft = out(await tool("create_post_draft", {
  posts: [
    { text: "1/ Building my own X connector", images: [{ url: "https://media.example/a.png", alt_text: "a screenshot" }] },
    { text: "2/ Code at github.com/someone/x-mcp" },
    { text: "3/ That's it 🎉" },
  ],
}));
assert.equal(calls.length, before, "drafting sends nothing anywhere");
assert.equal(draft.kind, "thread of 3 posts");
assert.equal(draft.estimated_cost_usd, 0.23);
assert.equal(draft.posts[1].has_link, true);

const refused = await tool("publish_draft", { draft_id: draft.draft_id, confirmed_by_user: false });
assert.equal(refused.isError, true);
assert.equal(xcalls("/2/tweets").length, 0, "nothing posted without confirmation");

const pub = out(await tool("publish_draft", { draft_id: draft.draft_id, confirmed_by_user: true }));
assert.equal(pub.posts.length, 3);
const posted = xcalls("/2/tweets");
assert.equal(posted.length, 3);
assert.deepEqual(posted[0].json.media.media_ids.length, 1);
assert.equal(posted[0].json.reply, undefined);
assert.equal(posted[1].json.reply.in_reply_to_tweet_id, pub.posts[0].id);
assert.equal(posted[2].json.reply.in_reply_to_tweet_id, pub.posts[1].id);
const up = xcalls("/2/media/upload")[0];
assert.equal(up.form.get("media_category"), "tweet_image");
assert.equal(up.form.get("media").size, 1000);
assert.equal(xcalls("/2/media/metadata")[0].json.metadata.alt_text.text, "a screenshot");
assert.match(pub.posts[2].url, /^https:\/\/x\.com\/tester\/status\/\d+$/);

const again = out(await tool("publish_draft", { draft_id: draft.draft_id, confirmed_by_user: true }));
assert.equal(again.already_published, true);
assert.equal(xcalls("/2/tweets").length, 3, "never posts the same draft twice");
assert.equal((await tool("delete_draft", { draft_id: draft.draft_id })).isError, true);

// ---------- partial failure, then resume ----------
const d2 = out(await tool("create_post_draft", { posts: [{ text: "first" }, { text: "second" }], quote_post_id: "https://x.com/someone/status/12345" }));
failNextPost = 0;
const n0 = xcalls("/2/tweets").length;
// fail the second post
const realFetch = globalThis.fetch;
let seen = 0;
globalThis.fetch = async (i, o = {}) => {
  const u = new URL(typeof i === "string" ? i : i.url);
  if (u.pathname === "/2/tweets" && (o.method ?? "GET") === "POST" && ++seen === 2) failNextPost = 1;
  return realFetch(i, o);
};
const partial = await tool("publish_draft", { draft_id: d2.draft_id, confirmed_by_user: true });
globalThis.fetch = realFetch;
assert.equal(partial.isError, true);
assert.match(partial.content[0].text, /Stopped after 1 of 2 posts.*credits/);
assert.equal(out(await tool("get_draft", { draft_id: d2.draft_id })).status, "partial");
const resumed = out(await tool("publish_draft", { draft_id: d2.draft_id, confirmed_by_user: true }));
assert.equal(resumed.posts.length, 2);
const p2 = xcalls("/2/tweets").slice(n0);
assert.equal(p2.filter((c) => c.json.text === "first").length, 1, "first post not repeated");
assert.equal(p2[0].json.quote_tweet_id, "12345");
assert.equal(p2.at(-1).json.reply.in_reply_to_tweet_id, resumed.posts[0].id);

// ---------- a bad image fails before anything goes public ----------
const d3 = out(await tool("create_post_draft", { posts: [{ text: "ok" }, { text: "big", images: [{ url: "https://media.example/big.jpg" }] }] }));
const n1 = xcalls("/2/tweets").length;
const bigFail = await tool("publish_draft", { draft_id: d3.draft_id, confirmed_by_user: true });
assert.equal(bigFail.isError, true);
assert.match(bigFail.content[0].text, /Nothing was published.*5 MB/);
assert.equal(xcalls("/2/tweets").length, n1);

// ---------- video: chunked upload ----------
const d4 = out(await tool("create_post_draft", { posts: [{ text: "video", video_url: "https://media.example/v.mp4" }] }));
const vpub = out(await tool("publish_draft", { draft_id: d4.draft_id, confirmed_by_user: true }));
assert.equal(vpub.published, true);
assert.equal(xcalls("/2/media/upload/initialize")[0].json.total_bytes, 9 * 1024 * 1024);
assert.equal(xcalls("/2/media/upload/initialize")[0].json.media_category, "tweet_video");
const appends = xcalls("/2/media/upload/v1/append");
assert.deepEqual(appends.map((c) => c.form.get("segment_index")), ["0", "1", "2"]);
assert.equal(appends[2].form.get("media").size, 1024 * 1024);
assert.equal(xcalls("/2/media/upload", "GET").at(-1).query.command, "STATUS");
assert.deepEqual(xcalls("/2/tweets").at(-1).json.media.media_ids, ["v1"]);

// ---------- drafts list and delete ----------
const d5 = out(await tool("create_post_draft", { posts: [{ text: "throwaway" }] }));
assert.ok(out(await tool("list_drafts")).some((d) => d.draft_id === d5.draft_id));
assert.equal(out(await tool("delete_draft", { draft_id: d5.draft_id })).deleted, d5.draft_id);
assert.equal((await tool("get_draft", { draft_id: d5.draft_id })).isError, true);

// ---------- delete_post ----------
assert.equal((await tool("delete_post", { post_id: "1001", confirmed_by_user: false })).isError, true);
assert.equal(xcalls("/2/tweets/1001", "DELETE").length, 0);
await tool("delete_post", { post_id: "https://x.com/tester/status/1001", confirmed_by_user: true });
assert.equal(xcalls("/2/tweets/1001", "DELETE").length, 1);

// ---------- OAuth 2.0 mode ----------
for (const k of ["X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_TOKEN_SECRET"]) delete env[k];
Object.assign(env, { X_CLIENT_ID: "cid", X_CLIENT_SECRET: "csec" });
assert.equal((await call("/oauth/start/wrong", { method: "GET" })).status, 401);
const start = await call("/oauth/start/" + SECRET, { method: "GET" });
assert.equal(start.status, 302);
const loc = new URL(start.headers.get("Location"));
assert.equal(loc.origin + loc.pathname, "https://x.com/i/oauth2/authorize");
assert.equal(loc.searchParams.get("redirect_uri"), "https://x-mcp.example.workers.dev/oauth/callback");
assert.equal(loc.searchParams.get("scope"), "tweet.read tweet.write users.read media.write offline.access");
assert.equal(loc.searchParams.get("code_challenge_method"), "S256");
const state = loc.searchParams.get("state");

const cb = await call(`/oauth/callback?code=CODE&state=${state}`, { method: "GET" });
assert.equal(cb.status, 200);
assert.match(cb.body, /Connected as @tester/);
const tokenCall = calls.find((c) => c.path === "/2/oauth2/token" && c.params.grant_type === "authorization_code");
assert.equal(tokenCall.headers.Authorization, "Basic " + Buffer.from("cid:csec").toString("base64"));
const challenge = createHash("sha256").update(tokenCall.params.code_verifier).digest("base64url");
assert.equal(challenge, loc.searchParams.get("code_challenge"));
assert.equal((await call(`/oauth/callback?code=CODE&state=${state}`, { method: "GET" })).status, 400, "state is single use");
assert.equal((await call(`/oauth/callback?code=CODE&state=<script>`, { method: "GET" })).body.includes("<script>"), false);

assert.equal(out(await tool("get_auth_status")).mode, "oauth2");
await tool("get_account");
assert.equal(calls.at(-1).auth, "Bearer AT1");
// token about to expire: refreshes, stores the new refresh token
const t = JSON.parse(store.get("oauth2_token"));
t.expires_at = Date.now() + 60_000;
store.set("oauth2_token", JSON.stringify(t));
await tool("get_account");
assert.equal(calls.at(-1).auth, "Bearer AT2");
assert.equal(JSON.parse(store.get("oauth2_token")).refresh_token, "RT2");

// ---------- misc ----------
assert.equal((await rpc({ jsonrpc: "2.0", id: 5, method: "resources/list" })).body.error.code, -32601);
assert.equal((await tool("nope")).isError, true);

console.log("All smoke tests passed");
