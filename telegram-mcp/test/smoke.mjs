// Offline smoke test: runs the real HTTP/MCP server against a fake Telegram.
// Usage: npm test   (compiles to dist/ first). No network, no Telegram account.
import assert from "node:assert/strict";
import { makeServer } from "../dist/src/mcp.js";
import { DraftStore } from "../dist/src/drafts.js";

const SECRET = "s".repeat(40);
const sent = [];
const cloudDrafts = [];
const chats = [
  { id: "111", title: "Mom", type: "user", unread: 2, pinned: true, archived: false },
  { id: "-100222", title: "WAYU Korea", type: "group", username: "wayu_korea", unread: 0, pinned: false, archived: false },
  { id: "333", title: "Mom's friend", type: "user", unread: 0, pinned: false, archived: false },
];
const fakeTg = {
  getMe: async () => ({ id: "42", name: "Tester", username: "tester", premium: false }),
  listChats: async (o) => chats.filter((c) => !o.unreadOnly || c.unread).filter((c) => !o.query || c.title.toLowerCase().includes(o.query.toLowerCase())).slice(0, o.limit),
  resolveChat: async (ref) => {
    const c = chats.find((c) => c.id === ref || c.title === ref || (c.username && `@${c.username}` === ref));
    if (!c) throw new Error(`No chat matches "${ref}".`);
    return c;
  },
  readMessages: async (id, o) => [{ id: 5, chat_id: id, date: "2026-12-10T00:00:00.000Z", from: "Mom", out: false, text: "Call me" }].slice(0, o.limit),
  searchMessages: async (o) => [{ id: 7, chat_id: o.chatId ?? "111", date: "", from: "Mom", out: false, text: `found ${o.query}` }],
  saveCloudDraft: async (id, text) => void cloudDrafts.push({ id, text }),
  sendText: async (id, text, replyTo) => {
    sent.push({ id, text, replyTo });
    return { id: 99, chat_id: id, date: "", from: "me", out: true, text };
  },
};

async function withServer(readOnly, fn) {
  const server = makeServer({ tg: fakeTg, drafts: new DraftStore(), readOnly }, SECRET);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base); } finally { server.close(); }
}

await withServer(false, async (base) => {
  const rpc = async (msg, path = `/mcp/${SECRET}`, headers = {}, method = "POST") => {
    const res = await fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: method === "POST" ? JSON.stringify(msg) : undefined,
    });
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    return { status: res.status, body };
  };
  const tool = async (name, args = {}) => (await rpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } })).body.result;
  const data = (r) => JSON.parse(r.content[0].text);

  // Auth and transport
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, "/mcp/wrong")).status, 401);
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, "/mcp")).status, 401);
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, "/mcp", { Authorization: `Bearer ${SECRET}` })).status, 200);
  assert.equal((await rpc(null, `/mcp/${SECRET}`, {}, "GET")).status, 405);
  assert.equal((await rpc(null, "/health", {}, "GET")).status, 200);

  // Handshake
  const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  assert.equal(init.body.result.protocolVersion, "2025-06-18");
  assert.equal((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  const names = (await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" })).body.result.tools.map((t) => t.name);
  assert.deepEqual(names, ["get_me", "list_chats", "read_messages", "search_messages", "draft_message", "list_drafts", "discard_draft", "send_draft"]);

  // Reading
  assert.equal(data(await tool("get_me")).username, "tester");
  assert.equal(data(await tool("list_chats", { unread_only: true })).length, 1);
  const read = data(await tool("read_messages", { chat: "Mom", limit: 5 }));
  assert.equal(read.chat.id, "111");
  assert.equal(read.messages[0].text, "Call me");
  assert.match((await tool("search_messages", { query: "invoice" })).content[0].text, /found invoice/);
  assert.equal((await tool("read_messages", { chat: "Nobody" })).isError, true);

  // Drafting never sends
  assert.equal((await tool("draft_message", { chat: "Mom", text: "" })).isError, true);
  assert.equal((await tool("draft_message", { chat: "Mom", text: "x".repeat(4097) })).isError, true);
  const d = data(await tool("draft_message", { chat: "Mom", text: "I'll call at 8", save_in_telegram: true }));
  assert.ok(d.draft_id.startsWith("d_"));
  assert.equal(d.to.title, "Mom");
  assert.equal(sent.length, 0);
  assert.deepEqual(cloudDrafts, [{ id: "111", text: "I'll call at 8" }]);
  assert.equal(data(await tool("list_drafts")).length, 1);

  // Sending refuses without approval, with changed text, or an unknown draft
  assert.match((await tool("send_draft", { draft_id: d.draft_id, text: "I'll call at 8", confirmed_by_user: false })).content[0].text, /Not sent/);
  assert.match((await tool("send_draft", { draft_id: d.draft_id, text: "I'll call at 9", confirmed_by_user: true })).content[0].text, /text differs/);
  assert.match((await tool("send_draft", { draft_id: "d_nope", text: "I'll call at 8", confirmed_by_user: true })).content[0].text, /no such draft/);
  assert.equal(sent.length, 0);

  // Approved send goes out once, exactly as drafted
  const ok = data(await tool("send_draft", { draft_id: d.draft_id, text: "I'll call at 8", confirmed_by_user: true }));
  assert.equal(ok.sent, true);
  assert.deepEqual(sent, [{ id: "111", text: "I'll call at 8", replyTo: undefined }]);
  assert.match((await tool("send_draft", { draft_id: d.draft_id, text: "I'll call at 8", confirmed_by_user: true })).content[0].text, /no such draft/);
  assert.equal(sent.length, 1);

  // Discard
  const d2 = data(await tool("draft_message", { chat: "@wayu_korea", text: "hi", reply_to: 12 }));
  assert.equal(d2.reply_to, 12);
  assert.equal(data(await tool("discard_draft", { draft_id: d2.draft_id })).discarded, true);
  assert.match((await tool("send_draft", { draft_id: d2.draft_id, text: "hi", confirmed_by_user: true })).content[0].text, /no such draft/);
  assert.equal(sent.length, 1);
});

// Read only mode hides send_draft and refuses it
await withServer(true, async (base) => {
  const res = await fetch(`${base}/mcp/${SECRET}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  const names = (await res.json()).result.tools.map((t) => t.name);
  assert.ok(!names.includes("send_draft"));
  const call = await fetch(`${base}/mcp/${SECRET}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "send_draft", arguments: { draft_id: "x", text: "x", confirmed_by_user: true } } }) });
  assert.match((await call.json()).result.content[0].text, /read only/);
});

console.log("smoke test passed");
