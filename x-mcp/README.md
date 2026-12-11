# x-mcp

Your own MCP server (a custom connector) that lets Claude draft and publish posts on your X account. It runs on Cloudflare Workers on the free plan, has no runtime dependencies, and keeps every secret in Cloudflare, never in the code. No Zapier or other middleman: it talks to the official X API directly.

## What Claude can do with it

| Tool | What it does |
| --- | --- |
| `get_account` | Username, name, bio, follower and post counts |
| `list_recent_posts` | Latest posts with text, links and like, repost and reply counts |
| `create_post_draft` | Saves a single post or a thread (up to 25 posts), each with up to 4 images or 1 video. Checks the length the way X counts it and shows the estimated cost. Sends nothing to X |
| `get_draft` / `list_drafts` / `delete_draft` | Look at, list or throw away saved drafts |
| `publish_draft` | Publishes a draft publicly. Refuses unless `confirmed_by_user` is true |
| `delete_post` | Deletes one of your posts. Refuses unless `confirmed_by_user` is true |
| `get_auth_status` | Which sign in method is active and the post length limit |

Posting is always two steps: Claude makes a draft and shows it to you, and publishes only after you say yes to that exact draft. A draft can't be edited after it is made (a change means a new draft), so the post you approved is the post that goes out. A draft is never published twice, and if a thread stops halfway (for example because credits ran out), publishing it again continues from the first post that isn't up yet.

## What X requires and what it costs

The X API has no free plan any more. It is pay per use with prepaid credits, no subscription and no minimum (prices from docs.x.com, checked December 2026; the Developer Console shows the current ones):

| Action | Price |
| --- | --- |
| Publish a post | $0.015 |
| Publish a post that contains a link | $0.20 |
| Read your own posts | $0.001 per post |
| Look up a user (for example `get_account`) | up to $0.01 |
| Alt text on an image | $0.005 |

So 100 plain posts cost about $1.50, but links are 13 times more expensive. Failed requests are not charged. You can set a spending limit per billing cycle in the console, and requests simply stop when it's reached.

New accounts can get free credits: $20 after the first credit purchase (credit or debit card, not prepaid, and it must be the only payment method), plus the first automatic top up matched up to $50. Free credits expire after 3 months, and X says the offer is rolling out gradually.

Other limits: 280 characters per post on a normal account (links count 23, Korean, Chinese, Japanese and emoji count 2), up to 4 images (5 MB each, JPG, PNG, WEBP or GIF) or 1 video (MP4, up to 512 MB and 20 minutes) per post, and 100 posts per 15 minutes. If you have X Premium, set `MAX_POST_LENGTH` in `wrangler.jsonc` higher (up to 25000).

Media must be at a public https URL when you publish. The server downloads it and uploads it to X itself.

## Setup

You need Node 20 or newer and a free Cloudflare account.

### 1. Make the X app

1. Go to console.x.com and sign in with the X account you want to post from. Accept the developer agreement and describe your use (for example "posting to my own account with my own tool").
2. Under **Billing**, add a card, buy a small amount of credits (a few dollars is plenty to start) and set a **spending limit**.
3. Click **New App** and give it a name like "My X Poster".
4. Open the app's **User authentication settings** and set:
   * App permissions: **Read and write**
   * Type of app: **Web App, Automated App or Bot**
   * Callback URI: `https://x-mcp.<your-subdomain>.workers.dev/oauth/callback` (use any placeholder for now if you don't know your subdomain yet; it only matters for OAuth 2.0)
   * Website URL: your site, for example `https://example.com`
5. Go to **Keys and tokens** and generate:
   * **API Key and Secret** (also called consumer keys)
   * **Access Token and Secret**. Generate these *after* setting Read and write, otherwise they can only read. If you generated them earlier, regenerate them.

X shows each secret only once, so put them straight into a password manager. Anyone who has them can post as you.

The console's labels change from time to time; if a name above doesn't match exactly, look for the closest one.

### 2. Install and configure

```bash
cd x-mcp
npm install
npx wrangler login                      # opens Cloudflare in your browser
npx wrangler kv namespace create STORE  # copy the id it prints
```

Paste that id into `wrangler.jsonc` in place of `PASTE_KV_NAMESPACE_ID_HERE`.

Set the secrets:

```bash
openssl rand -hex 32                    # makes a random secret, copy it
npx wrangler secret put MCP_SECRET      # paste that random secret
npx wrangler secret put X_API_KEY
npx wrangler secret put X_API_SECRET
npx wrangler secret put X_ACCESS_TOKEN
npx wrangler secret put X_ACCESS_TOKEN_SECRET
```

### 3. Test and deploy

```bash
npm test          # offline test against a fake X, no network and no credits used
npm run deploy
```

Deploy prints your Worker address, for example `https://x-mcp.<your-subdomain>.workers.dev`.

Quick check that the real API works (this only reads, and costs about one cent):

```bash
curl -s -X POST "https://x-mcp.<your-subdomain>.workers.dev/mcp/<MCP_SECRET>" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_account","arguments":{}}}'
```

### 4. Add it to Claude

In claude.ai go to **Customize > Connectors > Add custom connector**.

* **Name:** X
* **URL:** `https://x-mcp.<your-subdomain>.workers.dev/mcp/<MCP_SECRET>`
* **Authentication:** No sign-in

The secret inside the URL is what keeps strangers out, so treat the whole URL like a password. If your dialog has a **Request headers** section, you can instead use the plain URL ending in `/mcp` and add the header `Authorization` with the value `Bearer <MCP_SECRET>`.

For Claude Code:

```bash
claude mcp add --transport http x "https://x-mcp.<your-subdomain>.workers.dev/mcp" \
  --header "Authorization: Bearer <MCP_SECRET>"
```

## OAuth 2.0 instead of OAuth 1.0a (optional)

OAuth 1.0a above is the simplest for your own account: the access token never expires and there's no sign in step. If you'd rather use OAuth 2.0 (for example if X ever retires 1.0a):

1. In the app's User authentication settings, make sure the Callback URI is exactly `https://x-mcp.<your-subdomain>.workers.dev/oauth/callback`.
2. From **Keys and tokens**, copy the OAuth 2.0 **Client ID** and **Client Secret**, then:
   ```bash
   npx wrangler secret put X_CLIENT_ID
   npx wrangler secret put X_CLIENT_SECRET
   npx wrangler secret delete X_ACCESS_TOKEN   # OAuth 1.0a wins while all four of its secrets are set
   ```
3. Open `https://x-mcp.<your-subdomain>.workers.dev/oauth/start/<MCP_SECRET>` in your browser and approve. The page should say "Connected as @yourname".

It asks for `tweet.read tweet.write users.read media.write offline.access`. Access tokens last 2 hours; the server refreshes them by itself with the stored refresh token.

## How it works

* `src/index.ts` speaks MCP over Streamable HTTP in stateless mode: each POST is one JSON-RPC message with a JSON reply. It checks the secret in constant time and refuses to run if `MCP_SECRET` is shorter than 32 characters. It also serves the two OAuth 2.0 pages.
* `src/auth.ts` signs requests with OAuth 1.0a (HMAC-SHA1, checked against X's documented example in the test) or adds the OAuth 2.0 bearer token, refreshing it when it is close to expiry.
* `src/x.ts` calls `api.x.com/2`: posts, deletes, your profile and timeline, and media upload (simple upload for images, chunked upload in 4 MB pieces for video and GIF, then alt text).
* `src/drafts.ts` keeps drafts in the `STORE` KV namespace for 14 days (published ones are kept 30 days as a record).
* `src/text.ts` counts characters the way X does and estimates the cost.
* `src/tools.ts` defines the tools and blocks publishing and deleting without explicit confirmation.

## If something goes wrong

* **HTTP 402 / out of credits:** top up in the console under Billing, or raise the spending limit. Then publish the same draft again; it carries on where it stopped.
* **HTTP 403 when posting:** the app is read only, or the access token was made before you switched to Read and write. Set Read and write, regenerate the Access Token and Secret, and put them again with `wrangler secret put`.
* **HTTP 401:** a secret is wrong or was regenerated in the console. Put the current ones again.
* **"Not connected to X":** none of the sign in secrets are set.
* **Video still processing:** publish again after a minute; nothing was posted yet.
* **Logs:** `npx wrangler tail` shows live requests and errors.

## Ideas for later

* Upload images straight from a chat into a Cloudflare R2 bucket so they get a public URL automatically. R2 needs a payment method on the Cloudflare account.
* Scheduled posts with a Cron Trigger that publishes approved drafts at a set time.
* Replies and mentions (reading costs $0.005 per post, so keep it small).
