import { Env, XError, authMode, getOAuth2 } from "./auth";
import { Draft, createDraft, deleteDraft, getDraft, listDrafts, maxLength, preview, saveDraft } from "./drafts";
import { createPost, deletePost, getMe, getUser, listPosts, uploadFromUrl } from "./x";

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

const empty = { type: "object", properties: {}, additionalProperties: false };
const STALE_LOCK_MS = 3 * 60_000;

async function publish(env: Env, d: Draft) {
  const { username } = await getUser(env);
  const start = d.published.length;

  // Upload every remaining post's media first, so a bad link fails before anything goes public.
  const mediaIds: string[][] = [];
  for (const p of d.posts.slice(start)) {
    const ids: string[] = [];
    for (const im of p.images ?? []) ids.push((await uploadFromUrl(env, im.url, im.alt_text)).media_id);
    if (p.video_url) ids.push((await uploadFromUrl(env, p.video_url)).media_id);
    mediaIds.push(ids);
  }

  for (let i = start; i < d.posts.length; i++) {
    const replyTo = i === 0 ? d.reply_to_post_id : d.published[i - 1].id;
    const r = await createPost(env, {
      text: d.posts[i].text,
      media_ids: mediaIds[i - start],
      reply_to: replyTo,
      quote_post_id: i === 0 ? d.quote_post_id : undefined,
    });
    d.published.push({ id: r.id, url: `https://x.com/${username}/status/${r.id}` });
    await saveDraft(env, d); // record progress after every post
  }
}

export const tools: ToolDef[] = [
  {
    name: "get_account",
    title: "Get X account",
    description: "Show the connected X account: username, name, bio, followers, following and post counts.",
    inputSchema: empty,
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: (env) => getMe(env),
  },
  {
    name: "list_recent_posts",
    title: "List recent posts",
    description:
      "List the account's most recent posts (no reposts) with text, time, links and like, repost and reply counts. " +
      "Each post returned costs about $0.001 in X API credits.",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1, maximum: 100, default: 10 } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: (env, a) => listPosts(env, Math.min(Math.max(Number(a?.limit ?? 10), 1), 100)),
  },
  {
    name: "create_post_draft",
    title: "Create a post draft",
    description:
      "Save a post or a thread as a draft without publishing anything. Nothing is sent to X. " +
      "posts is a list: one item for a single post, several for a thread (each later post replies to the one before). " +
      "Each post has text and optionally up to 4 images or 1 video, given as public https URLs " +
      "(images JPG, PNG, WEBP or GIF up to 5 MB; video MP4). Text is checked against X's character count " +
      "(links count 23, Korean, Chinese and Japanese characters and emoji count 2). " +
      "Optional reply_to_post_id makes the first post a reply; quote_post_id quotes a post. " +
      "Drafts cannot be edited: make a new one instead. Show the user the returned preview, including the estimated cost.",
    inputSchema: {
      type: "object",
      properties: {
        posts: {
          type: "array",
          minItems: 1,
          maxItems: 25,
          items: {
            type: "object",
            properties: {
              text: { type: "string" },
              images: {
                type: "array",
                maxItems: 4,
                items: {
                  type: "object",
                  properties: {
                    url: { type: "string", description: "Public https URL of the image." },
                    alt_text: { type: "string", description: "Description for screen readers, up to 1000 characters." },
                  },
                  required: ["url"],
                  additionalProperties: false,
                },
              },
              video_url: { type: "string", description: "Public https URL of one MP4 video." },
            },
            additionalProperties: false,
          },
        },
        reply_to_post_id: { type: "string", description: "Post id or link to reply to." },
        quote_post_id: { type: "string", description: "Post id or link to quote." },
      },
      required: ["posts"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (env, a) => {
      const d = await createDraft(env, a);
      return { ...preview(env, d), next: "Show this to the user. Call publish_draft only after they approve this exact draft." };
    },
  },
  {
    name: "get_draft",
    title: "Check a draft",
    description: "Show a draft as it will be published, with character counts, estimated cost and, after publishing, the post links.",
    inputSchema: {
      type: "object",
      properties: { draft_id: { type: "string" } },
      required: ["draft_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (env, a) => preview(env, await getDraft(env, String(a.draft_id))),
  },
  {
    name: "list_drafts",
    title: "List drafts",
    description: "List saved drafts, newest first, with their status (draft, partial, published).",
    inputSchema: empty,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (env) =>
      (await listDrafts(env)).map((d) => ({
        draft_id: d.id,
        status: d.status,
        created_at: d.created_at,
        posts: d.posts.length,
        first_line: d.posts[0]?.text.split("\n")[0].slice(0, 80),
        published: d.published,
      })),
  },
  {
    name: "delete_draft",
    title: "Delete a draft",
    description: "Delete a saved draft that was not published. This touches nothing on X.",
    inputSchema: {
      type: "object",
      properties: { draft_id: { type: "string" } },
      required: ["draft_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    run: async (env, a) => {
      const d = await getDraft(env, String(a.draft_id));
      if (d.published.length) throw new Error("This draft is already (partly) published; it is kept as a record.");
      await deleteDraft(env, d.id);
      return { deleted: d.id };
    },
  },
  {
    name: "publish_draft",
    title: "Publish a draft to X",
    description:
      "PUBLICLY posts a saved draft (or thread) to X and spends X API credits. " +
      "Only call after the user has seen this exact draft and approved publishing it in their own words; " +
      "set confirmed_by_user to true only then. If a thread stops partway, calling this again continues " +
      "from the first post that is not up yet, and never posts the same draft twice.",
    inputSchema: {
      type: "object",
      properties: {
        draft_id: { type: "string" },
        confirmed_by_user: { type: "boolean", description: "Must be true: the user approved this exact draft." },
      },
      required: ["draft_id", "confirmed_by_user"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    run: async (env, a) => {
      if (a?.confirmed_by_user !== true) {
        throw new Error("Not published: confirmed_by_user must be true, and only after the user approves this exact draft.");
      }
      const d = await getDraft(env, String(a.draft_id));
      if (d.status === "published") {
        return { already_published: true, posts: d.published };
      }
      if (d.status === "publishing" && Date.now() - Date.parse(d.updated_at) < STALE_LOCK_MS) {
        throw new Error("This draft is being published right now. Check it with get_draft in a minute.");
      }
      d.status = "publishing";
      d.last_error = undefined;
      await saveDraft(env, d);
      try {
        await publish(env, d);
      } catch (e) {
        const err = e as XError;
        d.status = d.published.length ? "partial" : "draft";
        d.last_error = err.message;
        await saveDraft(env, d);
        const done = d.published.length;
        throw new XError(
          done
            ? `Stopped after ${done} of ${d.posts.length} posts: ${err.message}. Calling publish_draft again continues with post ${done + 1}.`
            : `Nothing was published: ${err.message}`,
          err.status,
          err.details,
        );
      }
      d.status = "published";
      await saveDraft(env, d);
      return { published: true, posts: d.published };
    },
  },
  {
    name: "delete_post",
    title: "Delete a post from X",
    description:
      "Permanently deletes one of the account's posts on X. Only call after the user asked to delete that exact post; " +
      "set confirmed_by_user to true only then.",
    inputSchema: {
      type: "object",
      properties: {
        post_id: { type: "string", description: "Post id or link." },
        confirmed_by_user: { type: "boolean" },
      },
      required: ["post_id", "confirmed_by_user"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    run: async (env, a) => {
      if (a?.confirmed_by_user !== true) throw new Error("Not deleted: confirmed_by_user must be true.");
      const m = String(a.post_id).match(/(\d{1,19})\/?$/);
      if (!m) throw new Error("post_id must be a post id or a link to a post.");
      return deletePost(env, m[1]);
    },
  },
  {
    name: "get_auth_status",
    title: "Get connection status",
    description: "Which sign in method is in use (OAuth 1.0a or 2.0), when an OAuth 2.0 token expires, and the post length limit.",
    inputSchema: empty,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (env) => {
      const mode = await authMode(env);
      const t = mode === "oauth2" ? await getOAuth2(env) : null;
      return {
        mode,
        max_post_length: maxLength(env),
        oauth2: t ? { expires_at: new Date(t.expires_at).toISOString(), scope: t.scope, has_refresh_token: !!t.refresh_token } : undefined,
        hint:
          mode === "none"
            ? "Not connected. Set the OAuth 1.0a secrets, or set X_CLIENT_ID and open /oauth/start/<MCP_SECRET>."
            : undefined,
      };
    },
  },
];

export async function runTool(env: Env, name: string, args: unknown): Promise<ToolResult> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
  try {
    const out = await tool.run(env, args ?? {});
    return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
  } catch (e) {
    const err = e as XError;
    const detail = err.details ? `\n${JSON.stringify(err.details)}` : "";
    return { content: [{ type: "text", text: `Error: ${err.message}${detail}` }], isError: true };
  }
}

export function listTools() {
  return tools.map(({ run, ...t }) => t);
}
