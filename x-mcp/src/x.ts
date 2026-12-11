// Thin client for the X API v2 (api.x.com).
// Docs: https://docs.x.com/x-api/posts/create-posts and https://docs.x.com/x-api/media/introduction

import { Env, XError, authHeader } from "./auth";

export const API = "https://api.x.com/2";
const USER_KEY = "x_user";

const IMAGE_MAX = 5 * 1024 * 1024; // simple upload limit for images
const GIF_MAX = 15 * 1024 * 1024;
const VIDEO_MAX = 512 * 1024 * 1024; // standard account limit
const CHUNK = 4 * 1024 * 1024; // X suggests 5 MB or less per append

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function xFetch(
  env: Env,
  method: "GET" | "POST" | "DELETE",
  path: string,
  opts: { query?: Record<string, string | undefined>; json?: unknown; form?: FormData } = {},
): Promise<any> {
  const u = new URL(API + path);
  for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined && v !== "") u.searchParams.set(k, v);
  const url = u.toString();
  const headers: Record<string, string> = { Authorization: await authHeader(env, method, url) };
  let body: BodyInit | undefined;
  if (opts.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.json);
  } else if (opts.form) {
    body = opts.form; // fetch sets the multipart boundary
  }
  const res = await fetch(url, { method, headers, body });
  const text = await res.text();
  let data: any;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const msg =
      data?.detail || data?.title || data?.errors?.[0]?.message || data?.error || `X API returned HTTP ${res.status}`;
    const hint =
      res.status === 402
        ? " (out of X API credits or over your spending limit: check Billing in console.x.com)"
        : res.status === 429
          ? " (rate limited: wait a few minutes)"
          : res.status === 401
            ? " (credentials rejected: check the secrets)"
            : res.status === 403
              ? " (forbidden: check the app has Read and write permission, then regenerate the access token)"
              : "";
    throw new XError(msg + hint, res.status, data);
  }
  return data;
}

export async function getMe(env: Env): Promise<any> {
  const r = await xFetch(env, "GET", "/users/me", {
    query: {
      "user.fields": "username,name,description,created_at,public_metrics,verified,verified_type,profile_image_url,url",
    },
  });
  if (r?.data?.id) await env.STORE.put(USER_KEY, JSON.stringify({ id: r.data.id, username: r.data.username }));
  return r.data;
}

export async function getUser(env: Env): Promise<{ id: string; username: string }> {
  const raw = await env.STORE.get(USER_KEY);
  if (raw) return JSON.parse(raw);
  const me = await getMe(env);
  return { id: me.id, username: me.username };
}

export async function listPosts(env: Env, limit: number) {
  const { id, username } = await getUser(env);
  const r = await xFetch(env, "GET", `/users/${id}/tweets`, {
    query: {
      max_results: String(Math.min(Math.max(limit, 5), 100)), // X requires 5 to 100
      "tweet.fields": "created_at,public_metrics,conversation_id,in_reply_to_user_id,attachments",
      exclude: "retweets",
    },
  });
  const posts = (r.data ?? []).slice(0, limit).map((p: any) => ({ ...p, url: `https://x.com/${username}/status/${p.id}` }));
  return { posts };
}

export async function createPost(
  env: Env,
  p: { text?: string; media_ids?: string[]; reply_to?: string; quote_post_id?: string },
): Promise<{ id: string; text: string }> {
  const body: any = {};
  if (p.text) body.text = p.text;
  if (p.media_ids?.length) body.media = { media_ids: p.media_ids };
  if (p.reply_to) body.reply = { in_reply_to_tweet_id: p.reply_to };
  if (p.quote_post_id) body.quote_tweet_id = p.quote_post_id;
  const r = await xFetch(env, "POST", "/tweets", { json: body });
  return r.data;
}

export async function deletePost(env: Env, id: string) {
  const r = await xFetch(env, "DELETE", `/tweets/${id}`);
  return r.data;
}

// ---------- media ----------

export type MediaKind = "image" | "gif" | "video";

async function download(url: string): Promise<Response> {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok || !res.body) throw new XError(`Could not download ${url} (HTTP ${res.status}).`);
  return res;
}

function kindOf(contentType: string, url: string): { kind: MediaKind; mime: string } {
  const ct = contentType.split(";")[0].trim().toLowerCase();
  const ext = new URL(url).pathname.split(".").pop()?.toLowerCase() ?? "";
  const byExt: Record<string, string> = {
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif",
    mp4: "video/mp4", mov: "video/quicktime",
  };
  const mime = ct.startsWith("image/") || ct.startsWith("video/") ? ct : byExt[ext] ?? ct;
  if (mime === "image/gif") return { kind: "gif", mime };
  if (["image/jpeg", "image/png", "image/webp"].includes(mime)) return { kind: "image", mime };
  if (mime === "video/mp4" || mime === "video/quicktime") return { kind: "video", mime };
  throw new XError(`Unsupported media type "${mime || "unknown"}" at ${url}. Use JPG, PNG, WEBP, GIF or MP4.`);
}

async function setAltText(env: Env, mediaId: string, alt: string) {
  await xFetch(env, "POST", "/media/metadata", {
    json: { id: mediaId, metadata: { alt_text: { text: alt.slice(0, 1000) } } },
  });
}

async function waitForProcessing(env: Env, mediaId: string, info: any, maxMs = 90_000) {
  const start = Date.now();
  while (info && info.state !== "succeeded") {
    if (info.state === "failed") throw new XError(`X could not process media ${mediaId}: ${JSON.stringify(info.error ?? info)}`);
    if (Date.now() - start > maxMs) throw new XError(`Media ${mediaId} is still processing. Try publishing again in a minute.`);
    await sleep(Math.min(Number(info.check_after_secs ?? 2), 10) * 1000);
    const r = await xFetch(env, "GET", "/media/upload", { query: { command: "STATUS", media_id: mediaId } });
    info = r?.data?.processing_info;
  }
}

// Reads a stream in fixed size pieces, so a video never has to fit in memory at once.
async function* chunks(stream: ReadableStream<Uint8Array>, size: number): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  let buf = new Uint8Array(size);
  let fill = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    let off = 0;
    while (off < value.length) {
      const n = Math.min(size - fill, value.length - off);
      buf.set(value.subarray(off, off + n), fill);
      fill += n;
      off += n;
      if (fill === size) {
        yield buf;
        buf = new Uint8Array(size);
        fill = 0;
      }
    }
  }
  if (fill > 0) yield buf.subarray(0, fill);
}

// Downloads a public file and uploads it to X. Returns the media id for POST /2/tweets.
export async function uploadFromUrl(env: Env, url: string, alt?: string): Promise<{ media_id: string; kind: MediaKind }> {
  const res = await download(url);
  const { kind, mime } = kindOf(res.headers.get("Content-Type") ?? "", url);
  const declared = Number(res.headers.get("Content-Length") ?? "0");
  let mediaId: string;

  if (kind === "image") {
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > IMAGE_MAX) throw new XError(`Image at ${url} is ${(bytes.length / 1048576).toFixed(1)} MB; X allows 5 MB.`);
    const form = new FormData();
    form.append("media", new Blob([bytes], { type: mime }), "image");
    form.append("media_category", "tweet_image");
    const r = await xFetch(env, "POST", "/media/upload", { form });
    mediaId = r.data.id;
    await waitForProcessing(env, mediaId, r.data.processing_info);
  } else {
    // Video and GIF go through the chunked upload, which needs the size up front.
    let total = declared;
    let body: ReadableStream<Uint8Array> = res.body!;
    if (!total) {
      const bytes = new Uint8Array(await res.arrayBuffer());
      total = bytes.length;
      body = new Blob([bytes]).stream();
    }
    const max = kind === "gif" ? GIF_MAX : VIDEO_MAX;
    if (total > max) throw new XError(`File at ${url} is ${(total / 1048576).toFixed(1)} MB; X allows ${max / 1048576} MB.`);
    const init = await xFetch(env, "POST", "/media/upload/initialize", {
      json: { media_type: mime, total_bytes: total, media_category: kind === "gif" ? "tweet_gif" : "tweet_video" },
    });
    mediaId = init.data.id;
    let i = 0;
    for await (const part of chunks(body, CHUNK)) {
      const form = new FormData();
      form.append("segment_index", String(i++));
      form.append("media", new Blob([part]), "chunk");
      await xFetch(env, "POST", `/media/upload/${mediaId}/append`, { form });
    }
    const fin = await xFetch(env, "POST", `/media/upload/${mediaId}/finalize`);
    await waitForProcessing(env, mediaId, fin?.data?.processing_info);
  }

  if (alt && kind !== "video") await setAltText(env, mediaId, alt);
  return { media_id: mediaId, kind };
}
