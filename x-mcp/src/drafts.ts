// Drafts live in KV because X has no draft API. A draft never changes after it is
// made: to edit, make a new draft. That way the post the user approved is exactly
// the post that gets published.

import { Env, randomString } from "./auth";
import { estimateCost, findLinks, weightedLength } from "./text";

export interface DraftPost {
  text: string;
  images?: { url: string; alt_text?: string }[];
  video_url?: string;
}

export interface Draft {
  id: string;
  created_at: string;
  updated_at: string;
  status: "draft" | "publishing" | "partial" | "published";
  posts: DraftPost[];
  reply_to_post_id?: string;
  quote_post_id?: string;
  published: { id: string; url: string }[];
  last_error?: string;
}

const PREFIX = "draft:";
const DRAFT_TTL = 14 * 24 * 3600;
const DONE_TTL = 30 * 24 * 3600;
export const MAX_THREAD = 25;

export function maxLength(env: Env): number {
  const n = Number(env.MAX_POST_LENGTH ?? "280");
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 25000) : 280;
}

function checkUrl(url: unknown, field: string): string {
  if (typeof url !== "string" || !/^https:\/\/\S+$/.test(url)) {
    throw new Error(`${field} must be a public https URL that the server can download.`);
  }
  return url;
}

function checkId(id: unknown, field: string): string | undefined {
  if (id === undefined || id === null || id === "") return undefined;
  const s = String(id).trim();
  const m = s.match(/(?:status\/)?(\d{1,19})\/?$/); // accepts a bare id or a post link
  if (!m) throw new Error(`${field} must be a post id or a link to a post.`);
  return m[1];
}

export function validatePosts(env: Env, raw: unknown): DraftPost[] {
  if (!Array.isArray(raw) || raw.length < 1) throw new Error("posts needs at least one post.");
  if (raw.length > MAX_THREAD) throw new Error(`A thread here is limited to ${MAX_THREAD} posts.`);
  const max = maxLength(env);
  return raw.map((p: any, i: number) => {
    const where = raw.length > 1 ? `Post ${i + 1}` : "The post";
    const text = typeof p?.text === "string" ? p.text.trim() : "";
    const images = Array.isArray(p?.images) ? p.images : [];
    const video = p?.video_url;
    if (!text && !images.length && !video) throw new Error(`${where} has no text and no media.`);
    const len = weightedLength(text);
    if (len > max) throw new Error(`${where} is ${len} characters as X counts them; the limit is ${max}.`);
    if (images.length && video) throw new Error(`${where}: use either up to 4 images or 1 video, not both.`);
    if (images.length > 4) throw new Error(`${where} has ${images.length} images; X allows 4.`);
    const out: DraftPost = { text };
    if (images.length) {
      out.images = images.map((im: any, j: number) => {
        const url = checkUrl(im?.url, `posts[${i}].images[${j}].url`);
        const alt = typeof im?.alt_text === "string" ? im.alt_text.slice(0, 1000) : undefined;
        return alt ? { url, alt_text: alt } : { url };
      });
    }
    if (video) out.video_url = checkUrl(video, `posts[${i}].video_url`);
    return out;
  });
}

export async function createDraft(env: Env, args: any): Promise<Draft> {
  const posts = validatePosts(env, args?.posts);
  const now = new Date().toISOString();
  const d: Draft = {
    id: randomString(9).replace(/[^A-Za-z0-9]/g, "").slice(0, 10) || randomString(6),
    created_at: now,
    updated_at: now,
    status: "draft",
    posts,
    reply_to_post_id: checkId(args?.reply_to_post_id, "reply_to_post_id"),
    quote_post_id: checkId(args?.quote_post_id, "quote_post_id"),
    published: [],
  };
  await saveDraft(env, d);
  return d;
}

export async function saveDraft(env: Env, d: Draft) {
  d.updated_at = new Date().toISOString();
  await env.STORE.put(PREFIX + d.id, JSON.stringify(d), {
    expirationTtl: d.status === "published" ? DONE_TTL : DRAFT_TTL,
  });
}

export async function getDraft(env: Env, id: string): Promise<Draft> {
  const raw = await env.STORE.get(PREFIX + String(id));
  if (!raw) throw new Error(`No draft with id ${id}. Drafts expire after 14 days.`);
  return JSON.parse(raw) as Draft;
}

export async function listDrafts(env: Env): Promise<Draft[]> {
  const out: Draft[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.STORE.list({ prefix: PREFIX, cursor });
    for (const k of page.keys) {
      const raw = await env.STORE.get(k.name);
      if (raw) out.push(JSON.parse(raw));
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor && out.length < 100);
  return out.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
}

export async function deleteDraft(env: Env, id: string) {
  await env.STORE.delete(PREFIX + id);
}

// What Claude shows the user before asking for a yes.
export function preview(env: Env, d: Draft) {
  const max = maxLength(env);
  return {
    draft_id: d.id,
    status: d.status,
    kind: d.posts.length > 1 ? `thread of ${d.posts.length} posts` : "single post",
    reply_to_post_id: d.reply_to_post_id,
    quote_post_id: d.quote_post_id,
    posts: d.posts.map((p, i) => ({
      n: i + 1,
      text: p.text,
      characters: `${weightedLength(p.text)} of ${max}`,
      images: p.images,
      video_url: p.video_url,
      has_link: findLinks(p.text).length > 0,
    })),
    estimated_cost_usd: estimateCost(d.posts.map((p) => p.text)),
    cost_note: "X charges about $0.015 per post, and $0.20 for a post that contains a link.",
    published: d.published,
    last_error: d.last_error,
  };
}
