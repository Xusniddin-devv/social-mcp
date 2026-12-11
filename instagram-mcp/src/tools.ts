import {
  Account,
  Env,
  InstagramError,
  configuredAccounts,
  createContainer,
  getAccount,
  getContainerStatus,
  getMedia,
  getProfile,
  getPublishingLimit,
  getStoredToken,
  listMedia,
  publishContainer,
  refreshToken,
  resolveAccount,
} from "./instagram";

export interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, boolean>;
  run: (env: Env, args: any) => Promise<unknown>;
}

// Every tool takes an optional account: the username (with or without @) or the
// slot number. Without it, the tool uses account 1.
const ACCOUNT_PROP = {
  account: {
    type: "string",
    description: "Which connected Instagram account: its username or its number from list_accounts. Default: account 1.",
  },
};

function withAccount(schema: Record<string, any>): Record<string, unknown> {
  return { ...schema, properties: { ...ACCOUNT_PROP, ...(schema.properties ?? {}) } };
}

async function pick(env: Env, a: any): Promise<{ acct: Account; username: string }> {
  const acct = await resolveAccount(env, a?.account);
  const profile = await getProfile(env, acct);
  return { acct, username: profile.username };
}

const CAPTION_MAX = 2200;
const HASHTAG_MAX = 30;
const MENTION_MAX = 20;

function checkCaption(caption?: string) {
  if (!caption) return;
  if (caption.length > CAPTION_MAX) throw new Error(`Caption is ${caption.length} characters; Instagram allows ${CAPTION_MAX}.`);
  const tags = caption.match(/#[\p{L}\p{N}_]+/gu)?.length ?? 0;
  if (tags > HASHTAG_MAX) throw new Error(`Caption has ${tags} hashtags; Instagram allows ${HASHTAG_MAX}.`);
  const mentions = caption.match(/@[\w.]+/g)?.length ?? 0;
  if (mentions > MENTION_MAX) throw new Error(`Caption has ${mentions} @mentions; Instagram allows ${MENTION_MAX}.`);
}

function checkUrl(url: unknown, field: string): string {
  if (typeof url !== "string" || !/^https:\/\/\S+$/.test(url)) {
    throw new Error(`${field} must be a public https URL that Instagram can download.`);
  }
  return url;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitUntilFinished(env: Env, acct: Account, id: string, maxMs = 30_000) {
  const start = Date.now();
  for (;;) {
    const s = await getContainerStatus(env, acct, id);
    if (s.status_code === "FINISHED" || s.status_code === "PUBLISHED") return s;
    if (s.status_code === "ERROR" || s.status_code === "EXPIRED") {
      throw new Error(`Container ${id} is ${s.status_code}: ${s.status ?? "no detail"}`);
    }
    if (Date.now() - start > maxMs) return s;
    await sleep(5_000);
  }
}

const RAW_TOOLS: ToolDef[] = [
  {
    name: "list_accounts",
    title: "List connected Instagram accounts",
    description: "List every Instagram account this server can act for, with its number and username. Account 1 is the default.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (env) => {
      const accounts = await configuredAccounts(env);
      const out = [];
      for (const a of accounts) {
        try {
          const p = await getProfile(env, a);
          out.push({ account: a.slot, username: p.username, default: a.slot === accounts[0].slot });
        } catch (e) {
          out.push({ account: a.slot, error: (e as Error).message });
        }
      }
      return { accounts: out };
    },
  },
  {
    name: "get_account",
    title: "Get Instagram account",
    description: "Show a connected Instagram account: username, account type, followers and post count.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (env, a) => {
      const acct = await resolveAccount(env, a?.account);
      return { account: acct.slot, ...(await getAccount(env, acct)) };
    },
  },
  {
    name: "list_recent_posts",
    title: "List recent posts",
    description: "List the account's most recent posts with captions, links, likes and comment counts.",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1, maximum: 50, default: 10 } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (env, a) => {
      const { acct, username } = await pick(env, a);
      return { username, ...(await listMedia(env, acct, Math.min(Math.max(Number(a?.limit ?? 10), 1), 50))) };
    },
  },
  {
    name: "create_post_draft",
    title: "Create a post draft (media container)",
    description:
      "Prepare a post on Instagram's side without publishing it. Returns a container_id to check and publish later. " +
      "Media must already be at public https URLs (images JPEG only). Containers expire after 24 hours. " +
      "kind: image (one photo), carousel (2 to 10 photos or videos), reel (video), story (photo or video).",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["image", "carousel", "reel", "story"] },
        caption: { type: "string", description: "Post caption. Max 2200 characters, 30 hashtags, 20 mentions. Not used for stories." },
        image_url: { type: "string", description: "Public https JPEG URL, for image or photo story." },
        video_url: { type: "string", description: "Public https video URL, for reel or video story." },
        alt_text: { type: "string", description: "Accessibility text, single image posts only." },
        items: {
          type: "array",
          minItems: 2,
          maxItems: 10,
          description: "Carousel items, in order. Each has image_url or video_url.",
          items: {
            type: "object",
            properties: { image_url: { type: "string" }, video_url: { type: "string" } },
            additionalProperties: false,
          },
        },
        share_to_feed: { type: "boolean", description: "Reels only: also show the reel on the main grid. Default true." },
        cover_url: { type: "string", description: "Reels only: public https JPEG to use as the cover." },
      },
      required: ["kind"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    run: async (env, a) => {
      const kind = a?.kind;
      if (kind !== "story") checkCaption(a?.caption);
      const { acct, username } = await pick(env, a);
      const draft = (o: Record<string, unknown>) => ({ username, ...o });
      if (kind === "image") {
        const r = await createContainer(env, acct, {
          image_url: checkUrl(a.image_url, "image_url"),
          caption: a.caption,
          alt_text: a.alt_text,
        });
        return draft({ container_id: r.id, next: "Call check_draft_status, then publish_draft after the user approves." });
      }
      if (kind === "reel") {
        const r = await createContainer(env, acct, {
          media_type: "REELS",
          video_url: checkUrl(a.video_url, "video_url"),
          caption: a.caption,
          cover_url: a.cover_url ? checkUrl(a.cover_url, "cover_url") : undefined,
          share_to_feed: a.share_to_feed === false ? "false" : undefined,
        });
        return draft({ container_id: r.id, next: "Video is processing. Call check_draft_status until FINISHED." });
      }
      if (kind === "story") {
        const p: Record<string, string> = { media_type: "STORIES" };
        if (a.image_url) p.image_url = checkUrl(a.image_url, "image_url");
        else p.video_url = checkUrl(a.video_url, "video_url");
        const r = await createContainer(env, acct, p);
        return draft({ container_id: r.id, next: "Call check_draft_status, then publish_draft after the user approves." });
      }
      if (kind === "carousel") {
        const items: any[] = Array.isArray(a.items) ? a.items : [];
        if (items.length < 2 || items.length > 10) throw new Error("A carousel needs 2 to 10 items.");
        const children: string[] = [];
        for (const [i, it] of items.entries()) {
          const r = it.video_url
            ? await createContainer(env, acct, {
                media_type: "VIDEO",
                video_url: checkUrl(it.video_url, `items[${i}].video_url`),
                is_carousel_item: "true",
              })
            : await createContainer(env, acct, {
                image_url: checkUrl(it.image_url, `items[${i}].image_url`),
                is_carousel_item: "true",
              });
          children.push(r.id);
        }
        if (items.some((it) => it.video_url)) {
          for (const c of children) await waitUntilFinished(env, acct, c);
        }
        const r = await createContainer(env, acct, {
          media_type: "CAROUSEL",
          children: children.join(","),
          caption: a.caption,
        });
        return draft({ container_id: r.id, children, next: "Call check_draft_status, then publish_draft after the user approves." });
      }
      throw new Error("kind must be image, carousel, reel or story.");
    },
  },
  {
    name: "check_draft_status",
    title: "Check draft status",
    description: "Check a container: FINISHED means ready to publish, IN_PROGRESS means still processing (check again in a minute), ERROR or EXPIRED means make a new draft.",
    inputSchema: {
      type: "object",
      properties: { container_id: { type: "string" } },
      required: ["container_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (env, a) => {
      const { acct, username } = await pick(env, a);
      return { username, ...(await getContainerStatus(env, acct, String(a.container_id))) };
    },
  },
  {
    name: "publish_draft",
    title: "Publish a draft to Instagram",
    description:
      "PUBLICLY posts a prepared container to the Instagram account. This cannot be undone from here. " +
      "Only call after the user has seen the exact caption, media and account and approved publishing in their own words; " +
      "set confirmed_by_user to true only then. account is required and must be the account the draft was made for.",
    inputSchema: {
      type: "object",
      properties: {
        account: {
          type: "string",
          description: "Required: the username (or number) of the account the user approved posting to.",
        },
        container_id: { type: "string" },
        confirmed_by_user: { type: "boolean", description: "Must be true: the user approved this exact post." },
      },
      required: ["account", "container_id", "confirmed_by_user"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    run: async (env, a) => {
      if (a?.confirmed_by_user !== true) {
        throw new Error("Not published: confirmed_by_user must be true, and only after the user approves the post.");
      }
      if (a?.account === undefined || a?.account === null || String(a.account).trim() === "") {
        throw new Error("Not published: name the account to post to, as the user approved it.");
      }
      const { acct, username } = await pick(env, a);
      const id = String(a.container_id);
      const status = await getContainerStatus(env, acct, id);
      if (status.status_code !== "FINISHED") {
        throw new Error(`Not published: container status is ${status.status_code}. Wait for FINISHED.`);
      }
      const r = await publishContainer(env, acct, id);
      const media = await getMedia(env, acct, r.id).catch(() => ({ id: r.id }));
      return { published: true, username, media };
    },
  },
  {
    name: "get_publishing_limit",
    title: "Get publishing limit",
    description: "How many posts were published through the API in the last 24 hours, and the limit.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (env, a) => {
      const { acct, username } = await pick(env, a);
      return { username, ...(await getPublishingLimit(env, acct)) };
    },
  },
  {
    name: "get_token_status",
    title: "Get token status",
    description: "When each Instagram token was last refreshed and when it expires (or just one account's, if account is given). Tokens refresh themselves weekly.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (env, a) => {
      const accounts = a?.account ? [await resolveAccount(env, a.account)] : await configuredAccounts(env);
      const out = [];
      for (const acct of accounts) {
        const t = await getStoredToken(env, acct);
        out.push({ account: acct.slot, refreshed_at: t.refreshed_at, expires_at: t.expires_at ?? "unknown until first refresh" });
      }
      return { tokens: out };
    },
  },
  {
    name: "refresh_token",
    title: "Refresh token now",
    description: "Refresh the Instagram token for another 60 days. The token must be at least 24 hours old.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    run: async (env, a) => {
      const acct = await resolveAccount(env, a?.account);
      const t = await refreshToken(env, acct);
      return { account: acct.slot, refreshed_at: t.refreshed_at, expires_at: t.expires_at };
    },
  },
];

// Add the optional account choice to every tool that doesn't define its own.
export const tools: ToolDef[] = RAW_TOOLS.map((t) =>
  t.name === "list_accounts" || (t.inputSchema as any).properties?.account
    ? t
    : { ...t, inputSchema: withAccount(t.inputSchema) },
);

export async function runTool(env: Env, name: string, args: unknown): Promise<ToolResult> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
  try {
    const out = await tool.run(env, args ?? {});
    return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
  } catch (e) {
    const err = e as InstagramError;
    const detail = err.details ? `\n${JSON.stringify(err.details)}` : "";
    return { content: [{ type: "text", text: `Error: ${err.message}${detail}` }], isError: true };
  }
}

export function listTools() {
  return tools.map(({ run, ...t }) => t);
}
