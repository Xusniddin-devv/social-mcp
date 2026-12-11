import { DraftStore, DRAFT_TTL_MS } from "./drafts.js";
import type { TelegramPort } from "./telegram.js";

const CALL_TIMEOUT_MS = 45_000;

function timeout<T>(p: Promise<T>, msg: string): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<T>((_, rej) => (t = setTimeout(() => rej(new Error(msg)), CALL_TIMEOUT_MS)))]).finally(
    () => clearTimeout(t),
  );
}

export interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

export interface Ctx {
  tg: TelegramPort;
  drafts: DraftStore;
  readOnly: boolean;
}

interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, boolean>;
  sends?: boolean;
  run: (ctx: Ctx, args: any) => Promise<unknown>;
}

const TEXT_MAX = 4096; // Telegram's limit for one text message

const clamp = (v: unknown, def: number, min: number, max: number) =>
  Math.min(Math.max(Number.isFinite(Number(v)) && v !== undefined ? Number(v) : def, min), max);

function checkText(text: unknown): string {
  if (typeof text !== "string" || !text.trim()) throw new Error("text must be a non empty string.");
  if (text.length > TEXT_MAX) throw new Error(`Message is ${text.length} characters; Telegram allows ${TEXT_MAX}.`);
  return text;
}

const chatProp = {
  type: "string",
  description: "Chat id from list_chats (best), @username, +phone number, \"me\" for Saved Messages, or the chat's exact title.",
};

export const tools: ToolDef[] = [
  {
    name: "get_me",
    title: "Get my Telegram account",
    description: "Show which Telegram account this connector is signed in as.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: ({ tg }) => tg.getMe(),
  },
  {
    name: "list_chats",
    title: "List chats",
    description:
      "List chats in the order Telegram shows them (pinned first, then newest), with unread counts and the last message. " +
      "Use query to filter by title or username. Does not mark anything as read.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 200, default: 30 },
        query: { type: "string", description: "Filter by part of the chat title or @username." },
        unread_only: { type: "boolean", default: false },
        archived: { type: "boolean", default: false, description: "List the Archive folder instead." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: ({ tg }, a) =>
      tg.listChats({
        limit: clamp(a?.limit, 30, 1, 200),
        query: typeof a?.query === "string" ? a.query : undefined,
        unreadOnly: a?.unread_only === true,
        archived: a?.archived === true,
      }),
  },
  {
    name: "read_messages",
    title: "Read recent messages",
    description:
      "Read the latest messages in one chat, oldest first. To page back, pass before_id = the smallest id you already have. " +
      "Reading here does not mark messages as read and sends no read receipts.",
    inputSchema: {
      type: "object",
      properties: {
        chat: chatProp,
        limit: { type: "integer", minimum: 1, maximum: 100, default: 30 },
        before_id: { type: "integer", description: "Only messages older than this message id." },
      },
      required: ["chat"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async ({ tg }, a) => {
      const chat = await tg.resolveChat(String(a.chat));
      const messages = await tg.readMessages(chat.id, {
        limit: clamp(a?.limit, 30, 1, 100),
        beforeId: a?.before_id ? Number(a.before_id) : undefined,
      });
      return { chat: { id: chat.id, title: chat.title, type: chat.type }, messages };
    },
  },
  {
    name: "search_messages",
    title: "Search messages",
    description:
      "Search message text. With chat, searches that one chat; without it, searches all your chats, groups and channels (newest first).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        chat: { ...chatProp, description: "Optional: limit the search to this chat. " + chatProp.description },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async ({ tg }, a) => {
      const query = String(a?.query ?? "").trim();
      if (!query) throw new Error("query is required.");
      const chatId = a?.chat ? (await tg.resolveChat(String(a.chat))).id : undefined;
      return tg.searchMessages({ query, chatId, limit: clamp(a?.limit, 20, 1, 100) });
    },
  },
  {
    name: "draft_message",
    title: "Draft a message (does not send)",
    description:
      "Prepare a text message for one chat without sending it. Returns a draft_id. Show the user the recipient and the exact text, " +
      "and only call send_draft after they approve that exact message. Drafts expire after one hour. " +
      "Set save_in_telegram to also put the text in that chat's input box in the user's Telegram apps (visible only to them).",
    inputSchema: {
      type: "object",
      properties: {
        chat: chatProp,
        text: { type: "string", description: "Exact message text, up to 4096 characters. Sent as plain text, no formatting." },
        reply_to: { type: "integer", description: "Optional: id of the message this replies to." },
        save_in_telegram: { type: "boolean", default: false },
      },
      required: ["chat", "text"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async ({ tg, drafts }, a) => {
      const text = checkText(a?.text);
      const chat = await tg.resolveChat(String(a.chat));
      const replyTo = a?.reply_to ? Number(a.reply_to) : undefined;
      const d = drafts.create({ chat_id: chat.id, chat_title: chat.title, text, reply_to: replyTo });
      if (a?.save_in_telegram === true) await tg.saveCloudDraft(chat.id, text, replyTo);
      return {
        draft_id: d.id,
        to: { id: chat.id, title: chat.title, type: chat.type, username: chat.username },
        text: d.text,
        reply_to: d.reply_to,
        expires_at: new Date(d.created_at + DRAFT_TTL_MS).toISOString(),
        next: "Show the user the recipient and this exact text. Call send_draft only after they approve it.",
      };
    },
  },
  {
    name: "list_drafts",
    title: "List unsent drafts",
    description: "Drafts made in the last hour that have not been sent.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async ({ drafts }) =>
      drafts.list().map((d) => ({ draft_id: d.id, to: d.chat_title, chat_id: d.chat_id, text: d.text, reply_to: d.reply_to })),
  },
  {
    name: "discard_draft",
    title: "Discard a draft",
    description: "Throw away a draft so it can't be sent.",
    inputSchema: {
      type: "object",
      properties: { draft_id: { type: "string" } },
      required: ["draft_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async ({ drafts }, a) => ({ discarded: drafts.delete(String(a?.draft_id)) }),
  },
  {
    name: "send_draft",
    title: "Send a draft as me",
    description:
      "SENDS a drafted message from the user's own Telegram account. It can't be unsent from here. " +
      "Only call after the user saw the recipient and the exact text and approved sending it in their own words. " +
      "Pass the same draft_id and text unchanged, and confirmed_by_user true. To change the text, make a new draft and ask again.",
    inputSchema: {
      type: "object",
      properties: {
        draft_id: { type: "string" },
        text: { type: "string", description: "Must equal the draft's text exactly." },
        confirmed_by_user: { type: "boolean", description: "Must be true: the user approved this exact message." },
      },
      required: ["draft_id", "text", "confirmed_by_user"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    sends: true,
    run: async ({ tg, drafts }, a) => {
      if (a?.confirmed_by_user !== true) {
        throw new Error("Not sent: confirmed_by_user must be true, and only after the user approves this exact message.");
      }
      const d = drafts.get(String(a?.draft_id));
      if (!d) throw new Error("Not sent: no such draft, or it expired. Make a new draft and ask the user again.");
      if (d.sent) throw new Error("Not sent: this draft was already sent once.");
      if (a?.text !== d.text) {
        throw new Error("Not sent: text differs from the approved draft. Make a new draft with the new text and ask the user again.");
      }
      d.sent = true; // mark first so a retry can't double send
      try {
        const msg = await tg.sendText(d.chat_id, d.text, d.reply_to);
        drafts.delete(d.id);
        return { sent: true, to: d.chat_title, message: msg };
      } catch (e: any) {
        // Only a clear refusal from Telegram means nothing went out; then the draft can be retried.
        if (e?.errorMessage) d.sent = false;
        else throw new Error(`Send result unknown (${e?.message ?? e}). Read the chat before drafting it again.`);
        throw e;
      }
    },
  },
];

export async function runTool(ctx: Ctx, name: string, args: unknown): Promise<ToolResult> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
  if (tool.sends && ctx.readOnly) {
    return { content: [{ type: "text", text: "Not sent: this server runs read only (TG_READ_ONLY=true)." }], isError: true };
  }
  try {
    const msg = tool.sends
      ? "Telegram didn't answer within 45 seconds. The message may or may not have gone out: read the chat before drafting it again."
      : "Telegram didn't answer within 45 seconds. Try again.";
    const out = await timeout(Promise.resolve(tool.run(ctx, args ?? {})), msg);
    return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
  } catch (e) {
    const err = e as any;
    const msg = err?.errorMessage ? `${err.errorMessage}${err.seconds ? ` (wait ${err.seconds}s)` : ""}` : err?.message ?? String(e);
    return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
  }
}

export function listTools(readOnly: boolean) {
  return tools.filter((t) => !(readOnly && t.sends)).map(({ run, sends, ...t }) => t);
}
