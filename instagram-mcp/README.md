# instagram-mcp

Your own MCP server (a custom connector) that lets Claude draft and publish posts to your Instagram account. It runs on Cloudflare Workers on the free plan, has no runtime dependencies, and keeps every secret in Cloudflare, never in the code.

## What Claude can do with it

| Tool | What it does |
| --- | --- |
| `list_accounts` | Every connected Instagram account, with its number and username |
| `get_account` | Username, account type, followers, post count |
| `list_recent_posts` | Latest posts with captions, links, likes and comments |
| `create_post_draft` | Prepares a photo, carousel (2 to 10 items), reel or story on Instagram's side without publishing it |
| `check_draft_status` | FINISHED means ready, IN_PROGRESS means a video is still processing |
| `publish_draft` | Publishes a draft publicly. Refuses unless `confirmed_by_user` is true and `account` names the account |
| `get_publishing_limit` | How many API posts were used in the last 24 hours |
| `get_token_status` / `refresh_token` | When the 60 day token expires; it also refreshes itself every Monday |

Every tool takes an optional `account` (username or number) and uses account 1 when it's left out.

Posting is always two steps: Claude makes a draft and shows it to you, and publishes only after you say yes to that exact post.

## What Instagram requires

* **A professional account.** Business or Creator. A personal account can't publish through the API. You can switch for free in the Instagram app under Settings, Account type and tools. No Facebook Page is needed.
* **Your own Meta app.** Standard Access is enough because the app only touches an account you own, so no App Review is needed.
* **Public media links.** Instagram downloads the file itself, so each image or video must be at a public https URL when the draft is made. Images must be JPEG. Your site, a public GitHub repo, or any image host works.
* **Limits.** 100 published posts per 24 hours (a carousel counts as one). Captions up to 2,200 characters, 30 hashtags and 20 @mentions. A draft that isn't published within 24 hours expires.
* **Not supported by the API:** shopping tags, branded content tags, filters.

## Setup

You need Node 20 or newer and a free Cloudflare account.

### 1. Make the Meta app and get a token

1. Go to developers.facebook.com, open My Apps and click **Create App**.
2. Use case: **Other**. App type: **Business**. Give it a name like "My Instagram Poster".
3. On the app dashboard, find **Instagram** and click **Set up**. This adds **API setup with Instagram login**.
4. Under **Generate access tokens**, click **Add account** and log in to your Instagram professional account.
5. Click **Generate token** next to your account and copy it. It is valid for 60 days, and this server refreshes it every week so it doesn't run out.

Keep the token private. Anyone who has it can post as you.

### 2. Install and configure

```bash
cd instagram-mcp
npm install
npx wrangler login                       # opens Cloudflare in your browser
```

Create the token storage and copy the id it prints:

```bash
npx wrangler kv namespace create TOKENS
```

Paste that id into `wrangler.jsonc` in place of `PASTE_KV_NAMESPACE_ID_HERE`.

Set the two secrets:

```bash
npx wrangler secret put IG_ACCESS_TOKEN  # paste the token from step 1
openssl rand -hex 32                     # makes a random secret, copy it
npx wrangler secret put MCP_SECRET       # paste that random secret
```

### 3. Test and deploy

```bash
npm test          # offline test against a fake Instagram, no network needed
npm run deploy
```

Deploy prints your Worker address, for example `https://instagram-mcp.<your-subdomain>.workers.dev`.

Quick check that the real API works (this only reads):

```bash
curl -s -X POST "https://instagram-mcp.<your-subdomain>.workers.dev/mcp/<MCP_SECRET>" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_account","arguments":{}}}'
```

### 4. Add it to Claude

In claude.ai go to **Customize > Connectors > Add custom connector**.

* **Name:** Instagram
* **URL:** `https://instagram-mcp.<your-subdomain>.workers.dev/mcp/<MCP_SECRET>`
* **Authentication:** No sign-in

The secret inside the URL is what keeps strangers out, so treat the whole URL like a password. If your dialog has a **Request headers** section, you can instead use the plain URL ending in `/mcp` and add the header `Authorization` with the value `Bearer <MCP_SECRET>`.

For Claude Code:

```bash
claude mcp add --transport http instagram "https://instagram-mcp.<your-subdomain>.workers.dev/mcp" \
  --header "Authorization: Bearer <MCP_SECRET>"
```

## More than one Instagram account

The server holds up to 5 accounts. Account 1 uses the `IG_ACCESS_TOKEN` secret; account 2 uses `IG_ACCESS_TOKEN_2`, and so on up to `IG_ACCESS_TOKEN_5`. To add one:

1. In the Meta app, open App roles, Roles, then Instagram Testers, and invite the account's username.
2. Accept the invite in Instagram: Settings, Apps and websites, Tester invites (or instagram.com/accounts/manage_access).
3. Under API setup with Instagram login, press Add account, then Generate token next to the new account.
4. Save the token as a Secret named `IG_ACCESS_TOKEN_2` (Cloudflare dashboard, Settings, Variables and secrets, or `npx wrangler secret put IG_ACCESS_TOKEN_2`).

No code change or connector change is needed. `list_accounts` shows the new account straight away, and the weekly cron refreshes every token.

## How it works

* `src/index.ts` speaks MCP over Streamable HTTP in stateless mode: each POST is one JSON-RPC message with a JSON reply. It checks the secret in constant time and refuses to run if `MCP_SECRET` is shorter than 32 characters. A weekly cron refreshes the token.
* `src/instagram.ts` calls `graph.instagram.com`. The first token comes from the `IG_ACCESS_TOKEN` secret; every refreshed token is stored in the `TOKENS` KV namespace.
* `src/tools.ts` defines the tools, checks captions and URLs before calling Instagram, and blocks publishing without explicit confirmation.

To use a newer Graph API version, change `IG_API_VERSION` in `wrangler.jsonc`.

## If something goes wrong

* **"Invalid OAuth access token":** the token expired or was revoked. Generate a new one in the Meta app dashboard and run `npx wrangler secret put IG_ACCESS_TOKEN` again. The server notices the new secret and uses it from then on.
* **"Only photo or video can be accepted as media type":** the image URL isn't a public JPEG. Open it in a private browser window to check.
* **Draft stuck in IN_PROGRESS:** videos take a while. Check again after a minute; Meta suggests checking once a minute for up to 5 minutes.
* **Token refresh logs:** `npx wrangler tail` shows the Monday refresh result.

## Ideas for later

* Upload images straight from a chat into a Cloudflare R2 bucket so they get a public URL automatically. R2's free tier is generous, but enabling it needs a payment method on the Cloudflare account.
* Comment reading and replies (needs the `instagram_business_manage_comments` permission).
* Post insights (reach, saves) for a weekly report.
