// Telegram side: a thin wrapper around GramJS (MTProto, signed in as your own
// user account). Everything the tools need goes through the TelegramPort
// interface, so the offline test can swap in a fake.

import { TelegramClient, Api } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import type { Dialog } from "telegram/tl/custom/dialog.js";
import { Logger, LogLevel } from "telegram/extensions/Logger.js";

export interface ChatSummary {
  id: string; // marked id: users as is, basic groups negative, channels and supergroups -100...
  title: string;
  type: "user" | "bot" | "group" | "channel" | "self";
  username?: string;
  unread: number;
  pinned: boolean;
  archived: boolean;
  last_message?: { date: string; text: string; out: boolean };
}

export interface MessageView {
  id: number;
  chat_id: string;
  chat_title?: string;
  date: string;
  from: string;
  from_id?: string;
  out: boolean;
  text: string;
  media?: string;
  reply_to?: number;
}

export interface Me {
  id: string;
  name: string;
  username?: string;
  phone_last4?: string;
  premium: boolean;
}

export interface TelegramPort {
  getMe(): Promise<Me>;
  listChats(opts: { limit: number; archived: boolean; unreadOnly: boolean; query?: string }): Promise<ChatSummary[]>;
  resolveChat(ref: string): Promise<ChatSummary>;
  readMessages(chatId: string, opts: { limit: number; beforeId?: number }): Promise<MessageView[]>;
  searchMessages(opts: { query: string; chatId?: string; limit: number }): Promise<MessageView[]>;
  saveCloudDraft(chatId: string, text: string, replyTo?: number): Promise<void>;
  sendText(chatId: string, text: string, replyTo?: number): Promise<MessageView>;
}

export interface TelegramConfig {
  apiId: number;
  apiHash: string;
  session: string;
}

export function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<T>((_, rej) => (t = setTimeout(() => rej(new Error(msg)), ms)))]).finally(() => clearTimeout(t));
}

const iso = (unix?: number) => (unix ? new Date(unix * 1000).toISOString() : "");

function displayName(e: any): string {
  if (!e) return "unknown";
  if (e.title) return e.title;
  const n = [e.firstName, e.lastName].filter(Boolean).join(" ");
  return n || (e.username ? `@${e.username}` : String(e.id ?? "unknown"));
}

function mediaKind(m: Api.Message): string | undefined {
  const media = m.media;
  if (!media) return undefined;
  if (m.photo) return "photo";
  if (m.voice) return "voice message";
  if (m.videoNote) return "video message";
  if (m.video) return "video";
  if (m.sticker) return "sticker";
  if (m.gif) return "gif";
  if (m.audio) return "audio";
  if (m.document) return `file${m.file?.name ? ` (${m.file.name})` : ""}`;
  if (m.poll) return "poll";
  if (m.geo) return "location";
  if (m.contact) return "contact";
  return media.className.replace(/^MessageMedia/, "").toLowerCase();
}

function chatType(d: Dialog): ChatSummary["type"] {
  const e: any = d.entity;
  if (e?.self) return "self";
  if (d.isUser) return e?.bot ? "bot" : "user";
  if (d.isChannel && !(e?.megagroup || e?.gigagroup)) return "channel";
  return "group";
}

export class GramTelegram implements TelegramPort {
  private client: TelegramClient;
  private connecting?: Promise<void>;
  private dialogs = new Map<string, Dialog>();
  private dialogsAt = 0;

  constructor(cfg: TelegramConfig) {
    this.client = new TelegramClient(new StringSession(cfg.session), cfg.apiId, cfg.apiHash, {
      connectionRetries: 5,
      autoReconnect: true,
      floodSleepThreshold: 20, // wait out short FLOOD_WAITs, fail on longer ones
      deviceModel: "telegram-mcp",
      appVersion: "0.1.0",
      baseLogger: new Logger(LogLevel.ERROR),
    });
    this.client.setParseMode(undefined); // send text exactly as written, no markdown
  }

  private async ready(): Promise<TelegramClient> {
    if (!this.client.connected) {
      this.connecting ??= this.client.connect().then(
        async () => {
          if (!(await this.client.checkAuthorization())) {
            throw new Error("The Telegram session is not signed in. Run `npm run login` again and update TG_SESSION.");
          }
        },
      ).finally(() => (this.connecting = undefined));
      await withTimeout(this.connecting, 30_000, "Couldn't reach Telegram within 30 seconds.");
    }
    return this.client;
  }

  private summarize(d: Dialog): ChatSummary {
    const e: any = d.entity;
    const m = d.message;
    return {
      id: d.id!.toString(),
      title: chatType(d) === "self" ? "Saved Messages" : d.title || d.name || displayName(e),
      type: chatType(d),
      username: e?.username ?? undefined,
      unread: d.unreadCount,
      pinned: d.pinned,
      archived: d.archived,
      last_message: m
        ? { date: iso(m.date), text: (m.message || mediaKind(m) || "").slice(0, 200), out: !!m.out }
        : undefined,
    };
  }

  // Dialog list doubles as the cache that turns a chat id into an input peer.
  private async loadDialogs(force = false): Promise<Map<string, Dialog>> {
    if (!force && this.dialogs.size && Date.now() - this.dialogsAt < 5 * 60_000) return this.dialogs;
    const c = await this.ready();
    const map = new Map<string, Dialog>();
    for (const archived of [false, true]) {
      for (const d of await c.getDialogs({ limit: 500, archived })) if (d.id) map.set(d.id.toString(), d);
    }
    this.dialogs = map;
    this.dialogsAt = Date.now();
    return map;
  }

  private async inputPeer(chatId: string): Promise<Api.TypeInputPeer> {
    let d = (await this.loadDialogs()).get(chatId);
    if (!d) d = (await this.loadDialogs(true)).get(chatId);
    if (d) return d.inputEntity;
    const c = await this.ready();
    return c.getInputEntity(chatId); // usernames, phone numbers, "me"
  }

  private view(m: Api.Message, chatId?: string, chatTitle?: string): MessageView {
    const sender: any = (m as any).sender;
    return {
      id: m.id,
      chat_id: chatId ?? (m as any).chatId?.toString() ?? "",
      chat_title: chatTitle ?? ((m as any).chat ? displayName((m as any).chat) : undefined),
      date: iso(m.date),
      from: m.out ? "me" : displayName(sender),
      from_id: (m as any).senderId?.toString(),
      out: !!m.out,
      text: m.message ?? "",
      media: mediaKind(m),
      reply_to: m.replyTo && "replyToMsgId" in m.replyTo ? m.replyTo.replyToMsgId : undefined,
    };
  }

  async getMe(): Promise<Me> {
    const me: any = await (await this.ready()).getMe();
    return {
      id: me.id.toString(),
      name: displayName(me),
      username: me.username ?? undefined,
      phone_last4: me.phone ? String(me.phone).slice(-4) : undefined,
      premium: !!me.premium,
    };
  }

  async listChats(o: { limit: number; archived: boolean; unreadOnly: boolean; query?: string }) {
    const all = [...(await this.loadDialogs(true)).values()]
      .filter((d) => d.archived === o.archived)
      .map((d) => this.summarize(d));
    const q = o.query?.trim().toLowerCase();
    return all
      .filter((c) => !o.unreadOnly || c.unread > 0)
      .filter((c) => !q || c.title.toLowerCase().includes(q) || c.username?.toLowerCase().includes(q.replace(/^@/, "")))
      .slice(0, o.limit);
  }

  // Accepts a chat id from list_chats, @username, +phone, "me", or a chat title.
  async resolveChat(ref: string): Promise<ChatSummary> {
    const r = ref.trim();
    if (!r) throw new Error("chat is empty.");
    const dialogs = await this.loadDialogs();
    if (/^-?\d+$/.test(r)) {
      const d = dialogs.get(r) ?? (await this.loadDialogs(true)).get(r);
      if (d) return this.summarize(d);
      throw new Error(`No chat with id ${r} in your chat list.`);
    }
    if (r === "me" || r.startsWith("@") || /^\+?\d{7,15}$/.test(r) || /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(r)) {
      try {
        const c = await this.ready();
        const peerId = (await c.getPeerId(r)).toString();
        const d = dialogs.get(peerId) ?? (await this.loadDialogs(true)).get(peerId);
        if (d) return this.summarize(d);
        const e: any = await c.getEntity(r);
        return { id: peerId, title: displayName(e), type: e.bot ? "bot" : e.className === "User" ? "user" : "group", username: e.username, unread: 0, pinned: false, archived: false };
      } catch {
        if (r.startsWith("@") || r.startsWith("+")) throw new Error(`Couldn't find ${r} on Telegram.`);
      }
    }
    const q = r.toLowerCase();
    const hits = [...dialogs.values()].map((d) => this.summarize(d));
    const exact = hits.filter((c) => c.title.toLowerCase() === q);
    const found = exact.length ? exact : hits.filter((c) => c.title.toLowerCase().includes(q));
    if (found.length === 1) return found[0];
    if (!found.length) throw new Error(`No chat matches "${r}". Use list_chats to find it.`);
    throw new Error(
      `"${r}" matches ${found.length} chats; use one of these ids: ` +
        found.slice(0, 10).map((c) => `${c.id} (${c.title})`).join(", "),
    );
  }

  // Reads history without marking anything as read.
  async readMessages(chatId: string, o: { limit: number; beforeId?: number }) {
    const c = await this.ready();
    const peer = await this.inputPeer(chatId);
    const title = this.dialogs.get(chatId) ? this.summarize(this.dialogs.get(chatId)!).title : undefined;
    const msgs = await c.getMessages(peer, { limit: o.limit, offsetId: o.beforeId ?? 0 });
    return msgs.filter((m) => m instanceof Api.Message).map((m) => this.view(m, chatId, title)).reverse();
  }

  async searchMessages(o: { query: string; chatId?: string; limit: number }) {
    const c = await this.ready();
    if (o.chatId) {
      const peer = await this.inputPeer(o.chatId);
      const msgs = await c.getMessages(peer, { search: o.query, limit: o.limit });
      return msgs.filter((m) => m instanceof Api.Message).map((m) => this.view(m, o.chatId));
    }
    const msgs = await c.getMessages(undefined as any, { search: o.query, limit: o.limit }); // messages.searchGlobal
    return msgs.filter((m) => m instanceof Api.Message).map((m) => this.view(m));
  }

  async saveCloudDraft(chatId: string, text: string, replyTo?: number) {
    const c = await this.ready();
    await c.invoke(
      new Api.messages.SaveDraft({
        peer: await this.inputPeer(chatId),
        message: text,
        replyTo: replyTo ? new Api.InputReplyToMessage({ replyToMsgId: replyTo }) : undefined,
      }),
    );
  }

  async sendText(chatId: string, text: string, replyTo?: number) {
    const c = await this.ready();
    const m = await c.sendMessage(await this.inputPeer(chatId), {
      message: text,
      replyTo,
      parseMode: false as any,
      linkPreview: true,
    });
    return this.view(m, chatId);
  }

  async disconnect() {
    await this.client.disconnect().catch(() => {});
  }
}
