// Authentication for the X API.
// Two ways, pick one:
//  * OAuth 1.0a with your own app's access token and secret (recommended for one account:
//    nothing expires and there is no sign-in flow).
//  * OAuth 2.0 Authorization Code with PKCE. You sign in once at /oauth/start/<MCP_SECRET>;
//    tokens live in KV and refresh themselves (access tokens last 2 hours).

export interface Env {
  STORE: KVNamespace;
  MCP_SECRET: string;
  MAX_POST_LENGTH?: string;
  X_API_KEY?: string;
  X_API_SECRET?: string;
  X_ACCESS_TOKEN?: string;
  X_ACCESS_TOKEN_SECRET?: string;
  X_CLIENT_ID?: string;
  X_CLIENT_SECRET?: string;
}

export const OAUTH2_SCOPES = ["tweet.read", "tweet.write", "users.read", "media.write", "offline.access"];
const AUTHORIZE_URL = "https://x.com/i/oauth2/authorize";
export const TOKEN_URL = "https://api.x.com/2/oauth2/token";
const OAUTH2_KEY = "oauth2_token";
const STATE_PREFIX = "oauth2_state:";

export class XError extends Error {
  constructor(message: string, public status?: number, public details?: unknown) {
    super(message);
  }
}

// ---------- helpers ----------

// RFC 3986 percent encoding, as OAuth 1.0a requires.
export function pct(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

function b64(bytes: ArrayBuffer | Uint8Array): string {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (const b of u) s += String.fromCharCode(b);
  return btoa(s);
}

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  return b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomString(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

// ---------- OAuth 1.0a ----------

export interface OAuth1Creds {
  consumerKey: string;
  consumerSecret: string;
  token: string;
  tokenSecret: string;
}

// Builds the Authorization header. `formParams` are only for
// application/x-www-form-urlencoded bodies; JSON and multipart bodies are not signed.
export async function oauth1Header(
  creds: OAuth1Creds,
  method: string,
  url: string,
  formParams: Record<string, string> = {},
  fixed?: { nonce: string; timestamp: string },
): Promise<string> {
  const u = new URL(url);
  const oauth: Record<string, string> = {
    oauth_consumer_key: creds.consumerKey,
    oauth_nonce: fixed?.nonce ?? randomString(24).replace(/[^A-Za-z0-9]/g, ""),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: fixed?.timestamp ?? String(Math.floor(Date.now() / 1000)),
    oauth_token: creds.token,
    oauth_version: "1.0",
  };
  const pairs: [string, string][] = [];
  for (const [k, v] of Object.entries(oauth)) pairs.push([pct(k), pct(v)]);
  for (const [k, v] of u.searchParams) pairs.push([pct(k), pct(v)]);
  for (const [k, v] of Object.entries(formParams)) pairs.push([pct(k), pct(v)]);
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1));
  const paramString = pairs.map(([k, v]) => `${k}=${v}`).join("&");
  const baseUrl = `${u.protocol}//${u.host}${u.pathname}`;
  const base = `${method.toUpperCase()}&${pct(baseUrl)}&${pct(paramString)}`;
  const key = `${pct(creds.consumerSecret)}&${pct(creds.tokenSecret)}`;
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const sig = b64(await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(base)));
  const header = { ...oauth, oauth_signature: sig };
  return (
    "OAuth " +
    Object.entries(header)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${pct(k)}="${pct(v)}"`)
      .join(", ")
  );
}

function oauth1Creds(env: Env): OAuth1Creds | null {
  if (env.X_API_KEY && env.X_API_SECRET && env.X_ACCESS_TOKEN && env.X_ACCESS_TOKEN_SECRET) {
    return {
      consumerKey: env.X_API_KEY,
      consumerSecret: env.X_API_SECRET,
      token: env.X_ACCESS_TOKEN,
      tokenSecret: env.X_ACCESS_TOKEN_SECRET,
    };
  }
  return null;
}

// ---------- OAuth 2.0 ----------

export interface StoredOAuth2 {
  access_token: string;
  refresh_token?: string;
  expires_at: number; // ms since epoch
  scope?: string;
  saved_at: string;
}

async function sha256b64url(text: string): Promise<string> {
  return b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

export function redirectUri(origin: string): string {
  return `${origin}/oauth/callback`;
}

// Step 1: send the browser to X's consent screen.
export async function oauth2StartUrl(env: Env, origin: string): Promise<string> {
  if (!env.X_CLIENT_ID) throw new XError("X_CLIENT_ID is not set, so OAuth 2.0 sign in is off.");
  const verifier = randomString(48); // 64 characters, within PKCE's 43 to 128
  const state = randomString(24);
  await env.STORE.put(STATE_PREFIX + state, verifier, { expirationTtl: 600 });
  const u = new URL(AUTHORIZE_URL);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", env.X_CLIENT_ID);
  u.searchParams.set("redirect_uri", redirectUri(origin));
  u.searchParams.set("scope", OAUTH2_SCOPES.join(" "));
  u.searchParams.set("state", state);
  u.searchParams.set("code_challenge", await sha256b64url(verifier));
  u.searchParams.set("code_challenge_method", "S256");
  return u.toString();
}

async function tokenRequest(env: Env, params: Record<string, string>): Promise<StoredOAuth2> {
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
  const body = new URLSearchParams(params);
  if (env.X_CLIENT_SECRET) {
    headers.Authorization = "Basic " + btoa(`${env.X_CLIENT_ID}:${env.X_CLIENT_SECRET}`);
  } else {
    body.set("client_id", env.X_CLIENT_ID ?? "");
  }
  const res = await fetch(TOKEN_URL, { method: "POST", headers, body });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new XError(data.error_description || data.error || `Token request failed with HTTP ${res.status}`, res.status, data);
  }
  const stored: StoredOAuth2 = {
    access_token: data.access_token,
    refresh_token: data.refresh_token ?? params.refresh_token,
    expires_at: Date.now() + Number(data.expires_in ?? 7200) * 1000,
    scope: data.scope,
    saved_at: new Date().toISOString(),
  };
  await env.STORE.put(OAUTH2_KEY, JSON.stringify(stored));
  return stored;
}

// Step 2: X redirects back here with ?code&state.
export async function oauth2Callback(env: Env, origin: string, code: string, state: string): Promise<StoredOAuth2> {
  const key = STATE_PREFIX + state;
  const verifier = await env.STORE.get(key);
  if (!verifier) throw new XError("Unknown or expired sign in attempt. Start again from /oauth/start.");
  await env.STORE.delete(key);
  return tokenRequest(env, {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri(origin),
    code_verifier: verifier,
  });
}

export async function getOAuth2(env: Env): Promise<StoredOAuth2 | null> {
  const raw = await env.STORE.get(OAUTH2_KEY);
  return raw ? (JSON.parse(raw) as StoredOAuth2) : null;
}

export async function refreshOAuth2(env: Env): Promise<StoredOAuth2> {
  const current = await getOAuth2(env);
  if (!current?.refresh_token) throw new XError("No refresh token stored. Sign in again at /oauth/start/<MCP_SECRET>.");
  try {
    return await tokenRequest(env, { grant_type: "refresh_token", refresh_token: current.refresh_token });
  } catch (e) {
    // Refresh tokens are single use. If another request refreshed a moment ago, use its result.
    const again = await getOAuth2(env);
    if (again && again.refresh_token !== current.refresh_token && again.expires_at > Date.now() + 60_000) return again;
    throw e;
  }
}

async function oauth2Bearer(env: Env): Promise<string | null> {
  if (!env.X_CLIENT_ID) return null;
  let t = await getOAuth2(env);
  if (!t) return null;
  if (t.expires_at < Date.now() + 5 * 60_000) t = await refreshOAuth2(env);
  return `Bearer ${t.access_token}`;
}

// ---------- pick a method ----------

export type AuthMode = "oauth1" | "oauth2" | "none";

export async function authMode(env: Env): Promise<AuthMode> {
  if (oauth1Creds(env)) return "oauth1";
  if (env.X_CLIENT_ID && (await getOAuth2(env))) return "oauth2";
  return "none";
}

// Authorization header for a request. Bodies we send are JSON or multipart, so
// only query parameters take part in the OAuth 1.0a signature.
export async function authHeader(env: Env, method: string, url: string): Promise<string> {
  const c = oauth1Creds(env);
  if (c) return oauth1Header(c, method, url);
  const bearer = await oauth2Bearer(env);
  if (bearer) return bearer;
  throw new XError(
    "Not connected to X. Set the four OAuth 1.0a secrets (X_API_KEY, X_API_SECRET, X_ACCESS_TOKEN, " +
      "X_ACCESS_TOKEN_SECRET), or set X_CLIENT_ID and sign in once at /oauth/start/<MCP_SECRET>.",
  );
}
