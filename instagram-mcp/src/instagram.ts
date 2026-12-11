// Thin client for the Instagram API with Instagram Login (graph.instagram.com).
// Docs: https://developers.facebook.com/docs/instagram-platform/content-publishing/

export interface Env {
  TOKENS: KVNamespace;
  IG_ACCESS_TOKEN?: string; // account 1 token, pasted once as a secret
  IG_ACCESS_TOKEN_2?: string; // account 2, and so on up to IG_ACCESS_TOKEN_5
  IG_ACCESS_TOKEN_3?: string;
  IG_ACCESS_TOKEN_4?: string;
  IG_ACCESS_TOKEN_5?: string;
  MCP_SECRET: string; // shared secret that guards the MCP endpoint
  IG_API_VERSION?: string; // default v25.0
}

export const MAX_ACCOUNTS = 5;

// One Instagram account the server can act for. Slot 1 keeps the original
// secret and KV key names, so an existing single account setup keeps working.
export interface Account {
  slot: number;
  secretName: string;
  tokenKey: string;
  profileKey: string;
}

export function accountSlot(slot: number): Account {
  return slot === 1
    ? { slot, secretName: "IG_ACCESS_TOKEN", tokenKey: "ig_token", profileKey: "ig_profile" }
    : { slot, secretName: `IG_ACCESS_TOKEN_${slot}`, tokenKey: `ig_token_${slot}`, profileKey: `ig_profile_${slot}` };
}

function seedSecret(env: Env, acct: Account): string | undefined {
  return (env as unknown as Record<string, string | undefined>)[acct.secretName] || undefined;
}

// Slots that have a token: a secret, or a refreshed token already in KV.
export async function configuredAccounts(env: Env): Promise<Account[]> {
  const out: Account[] = [];
  for (let n = 1; n <= MAX_ACCOUNTS; n++) {
    const acct = accountSlot(n);
    if (seedSecret(env, acct) || (await env.TOKENS.get(acct.tokenKey))) out.push(acct);
  }
  return out;
}

export interface StoredToken {
  token: string;
  refreshed_at: string; // ISO time
  expires_at?: string; // ISO time, when known
  seed_hash?: string; // hash of the IG_ACCESS_TOKEN secret this token grew from
}

async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class InstagramError extends Error {
  constructor(message: string, public status?: number, public details?: unknown) {
    super(message);
  }
}

export function apiBase(env: Env): string {
  return `https://graph.instagram.com/${env.IG_API_VERSION || "v25.0"}`;
}

export async function getStoredToken(env: Env, acct: Account): Promise<StoredToken> {
  const seed = seedSecret(env, acct);
  const raw = await env.TOKENS.get(acct.tokenKey);
  if (raw) {
    const stored = JSON.parse(raw) as StoredToken;
    // If you put a new secret for this account, use it instead of the old refreshed one.
    const fresh = seed && stored.seed_hash !== (await sha256(seed));
    if (!fresh) return stored;
  }
  if (seed) return { token: seed, refreshed_at: "unknown (initial secret)" };
  throw new InstagramError(`No Instagram token for account ${acct.slot}. Set the ${acct.secretName} secret.`);
}

async function call(
  env: Env,
  acct: Account,
  method: "GET" | "POST",
  path: string,
  params: Record<string, string | undefined> = {},
): Promise<any> {
  const { token } = await getStoredToken(env, acct);
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") clean[k] = v;

  let url = `${apiBase(env)}${path}`;
  const init: RequestInit = { method, headers: { Authorization: `Bearer ${token}` } };
  if (method === "GET") {
    const qs = new URLSearchParams(clean).toString();
    if (qs) url += `?${qs}`;
  } else {
    init.body = new URLSearchParams(clean);
  }

  const res = await fetch(url, init);
  const text = await res.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text };
  }
  if (!res.ok || body?.error) {
    const msg = body?.error?.message || `Instagram API returned HTTP ${res.status}`;
    throw new InstagramError(msg, res.status, body?.error ?? body);
  }
  return body;
}

export interface Profile {
  id: string;
  username: string;
}

// The account's Instagram user id and username, cached in KV.
export async function getProfile(env: Env, acct: Account): Promise<Profile> {
  const cached = await env.TOKENS.get(acct.profileKey);
  if (cached) return JSON.parse(cached) as Profile;
  const me = await call(env, acct, "GET", "/me", { fields: "user_id,username" });
  const profile = { id: String(me.user_id ?? me.id), username: String(me.username ?? "") };
  await env.TOKENS.put(acct.profileKey, JSON.stringify(profile));
  return profile;
}

async function getUserId(env: Env, acct: Account): Promise<string> {
  return (await getProfile(env, acct)).id;
}

// Pick an account by slot number or username. No choice means account 1.
export async function resolveAccount(env: Env, choice?: unknown): Promise<Account> {
  const accounts = await configuredAccounts(env);
  if (accounts.length === 0) {
    throw new InstagramError("No Instagram account is set up. Set the IG_ACCESS_TOKEN secret.");
  }
  if (choice === undefined || choice === null || choice === "") return accounts[0];
  const wanted = String(choice).trim().replace(/^@/, "").toLowerCase();
  if (/^\d+$/.test(wanted)) {
    const hit = accounts.find((a) => a.slot === Number(wanted));
    if (hit) return hit;
  } else {
    for (const a of accounts) {
      const p = await getProfile(env, a).catch(() => null);
      if (p && p.username.toLowerCase() === wanted) return a;
    }
  }
  throw new InstagramError(`No connected Instagram account matches "${String(choice)}". Call list_accounts to see them.`);
}

export function getAccount(env: Env, acct: Account) {
  return call(env, acct, "GET", "/me", {
    fields:
      "user_id,username,name,account_type,profile_picture_url,followers_count,follows_count,media_count",
  });
}

export async function listMedia(env: Env, acct: Account, limit: number) {
  const id = await getUserId(env, acct);
  return call(env, acct, "GET", `/${id}/media`, {
    fields:
      "id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count",
    limit: String(limit),
  });
}

export async function createContainer(env: Env, acct: Account, params: Record<string, string | undefined>) {
  const id = await getUserId(env, acct);
  return call(env, acct, "POST", `/${id}/media`, params);
}

export function getContainerStatus(env: Env, acct: Account, containerId: string) {
  return call(env, acct, "GET", `/${containerId}`, { fields: "id,status_code,status" });
}

export async function publishContainer(env: Env, acct: Account, containerId: string) {
  const id = await getUserId(env, acct);
  return call(env, acct, "POST", `/${id}/media_publish`, { creation_id: containerId });
}

export function getMedia(env: Env, acct: Account, mediaId: string) {
  return call(env, acct, "GET", `/${mediaId}`, {
    fields: "id,permalink,media_type,media_product_type,timestamp",
  });
}

export async function getPublishingLimit(env: Env, acct: Account) {
  const id = await getUserId(env, acct);
  return call(env, acct, "GET", `/${id}/content_publishing_limit`, { fields: "config,quota_usage" });
}

// Long lived tokens last 60 days. A token at least 24 hours old can be refreshed
// for another 60 days. The cron trigger calls this weekly.
export async function refreshToken(env: Env, acct: Account): Promise<StoredToken> {
  const { token } = await getStoredToken(env, acct);
  const url = new URL("https://graph.instagram.com/refresh_access_token");
  url.searchParams.set("grant_type", "ig_refresh_token");
  url.searchParams.set("access_token", token);
  const res = await fetch(url.toString());
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new InstagramError(
      body?.error?.message || `Token refresh failed with HTTP ${res.status}`,
      res.status,
      body?.error,
    );
  }
  const now = Date.now();
  const stored: StoredToken = {
    token: body.access_token,
    refreshed_at: new Date(now).toISOString(),
    expires_at: body.expires_in
      ? new Date(now + Number(body.expires_in) * 1000).toISOString()
      : undefined,
    seed_hash: seedSecret(env, acct) ? await sha256(seedSecret(env, acct)!) : undefined,
  };
  await env.TOKENS.put(acct.tokenKey, JSON.stringify(stored));
  return stored;
}
