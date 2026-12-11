# social-mcp

Three MCP servers you host yourself, so Claude (or any MCP client) can draft posts for **X**, **Instagram** and **Telegram** and publish them only after you approve the exact post.

No Zapier or other middleman. Each server talks to the platform's official API, and every secret stays in your own Cloudflare account or `.env` file, never in the code.

> **Fastest way to set it up:** copy the prompt in [SETUP_WITH_AI.md](SETUP_WITH_AI.md) into Claude Code or another coding agent. It clones this repo, asks you for your own keys and walks you through deploying, one step at a time.

## How it works

```mermaid
flowchart LR
    You(["You"]) <-->|chat| AI["Claude or any<br/>MCP client"]
    AI -->|"MCP over HTTPS<br/>secret in URL or Bearer header"| XS["x-mcp<br/>Cloudflare Worker"]
    AI -->|MCP over HTTPS| IS["instagram-mcp<br/>Cloudflare Worker"]
    AI -->|"MCP over HTTPS<br/>via Cloudflare Tunnel"| TS["telegram-mcp<br/>Node server in Docker"]
    XS --> XAPI[("X API v2")]
    IS --> IAPI[("Instagram Graph API")]
    TS --> TAPI[("Telegram client API<br/>MTProto")]
    XS -.drafts.-> KV1[("Cloudflare KV")]
    IS -.tokens.-> KV2[("Cloudflare KV")]
```

Every server speaks MCP over plain HTTPS (Streamable HTTP, stateless, JSON replies). A long random secret, either in the URL path or in an `Authorization: Bearer` header, keeps strangers out.

### Nothing goes out without your yes

```mermaid
sequenceDiagram
    participant You
    participant AI as Claude
    participant S as MCP server
    participant P as X, Instagram or Telegram
    You->>AI: "post about my new release"
    AI->>S: create draft
    S-->>AI: draft id (nothing sent yet)
    AI->>You: shows the exact text, media and account
    You->>AI: "yes, post it"
    AI->>S: publish draft id, confirmed_by_user = true
    S->>S: checks the draft is unchanged and unpublished
    S->>P: publish
    P-->>S: post id
    S-->>AI: link to the live post
```

The rule is enforced by the server, not only by instructions to the AI:

* Drafts can't be edited. A change means a new draft and a new yes.
* Publishing refuses unless `confirmed_by_user` is true.
* A draft is never published twice. An X thread that stops halfway (for example when credits run out) continues from the first post that isn't up yet.
* Telegram sends only when the text matches the draft word for word, and reading never marks messages as read.

## The three connectors

| Connector | Runs on | Runtime dependencies | Status |
| --- | --- | --- | --- |
| [x-mcp](x-mcp) | Cloudflare Workers, free plan | none | Passes offline tests against a fake X |
| [instagram-mcp](instagram-mcp) | Cloudflare Workers, free plan | none | Live on two of my own accounts |
| [telegram-mcp](telegram-mcp) | Small Node server (Docker) behind a Cloudflare Tunnel | GramJS | Passes offline tests against a fake Telegram |

### x-mcp tools

| Tool | What it does |
| --- | --- |
| `get_account` | Username, name, bio, follower and post counts |
| `list_recent_posts` | Latest posts with like, repost and reply counts |
| `create_post_draft` | Saves a post or a thread (up to 25 posts), each with up to 4 images or 1 video. Checks length the way X counts it and shows the estimated cost |
| `get_draft` / `list_drafts` / `delete_draft` | Look at, list or throw away drafts |
| `publish_draft` | Publishes a draft. Refuses without `confirmed_by_user` |
| `delete_post` | Deletes one of your posts. Refuses without `confirmed_by_user` |
| `get_auth_status` | Which sign in method is active and the post length limit |

### instagram-mcp tools

| Tool | What it does |
| --- | --- |
| `list_accounts` | Every connected account (up to 5) with its number and username |
| `get_account` | Username, account type, followers, post count |
| `list_recent_posts` | Latest posts with captions, likes and comments |
| `create_post_draft` | Prepares a photo, carousel (2 to 10 items), reel or story without publishing |
| `check_draft_status` | Whether a video draft has finished processing |
| `publish_draft` | Publishes a draft on the account you name. Refuses without `confirmed_by_user` |
| `get_publishing_limit` | API posts used in the last 24 hours |
| `get_token_status` / `refresh_token` | Token expiry; tokens also refresh themselves every Monday |

### telegram-mcp tools

| Tool | What it does |
| --- | --- |
| `get_me` | Which account the connector is signed in as |
| `list_chats` | Your chats with unread counts and last message |
| `read_messages` | Latest messages in one chat, with paging |
| `search_messages` | Search one chat or all of them |
| `draft_message` | Prepares a message for one chat without sending it |
| `list_drafts` / `discard_draft` | See or throw away unsent drafts |
| `send_draft` | Sends a draft as you, only if the text matches exactly |

## Quick start

You need Node 20 or newer. For X and Instagram you also need a free Cloudflare account. Pick the connectors you want; they are independent.

### X

1. **Get keys:** at console.x.com create a developer account, add a few dollars of credits, set a spending limit, create an app with **Read and write** permission, then generate the API Key and Secret and the Access Token and Secret (in that order).
2. **Storage and secrets:**
   ```bash
   cd x-mcp && npm install && npx wrangler login
   npx wrangler kv namespace create STORE   # paste the id into wrangler.jsonc
   openssl rand -hex 32                     # your MCP_SECRET
   npx wrangler secret put MCP_SECRET
   npx wrangler secret put X_API_KEY
   npx wrangler secret put X_API_SECRET
   npx wrangler secret put X_ACCESS_TOKEN
   npx wrangler secret put X_ACCESS_TOKEN_SECRET
   ```
3. **Test and deploy:** `npm test` (offline, free), then `npm run deploy`.

Full guide, prices and the OAuth 2.0 option: [x-mcp/README.md](x-mcp/README.md)

### Instagram

1. **Get a token:** switch your Instagram to a Creator or Business account (free, in the app). At developers.facebook.com create an app (use case Other, type Business), add the Instagram product, add your account under **API setup with Instagram login** and press **Generate token**.
2. **Storage and secrets:**
   ```bash
   cd instagram-mcp && npm install && npx wrangler login
   npx wrangler kv namespace create TOKENS  # paste the id into wrangler.jsonc
   npx wrangler secret put IG_ACCESS_TOKEN
   openssl rand -hex 32                     # your MCP_SECRET
   npx wrangler secret put MCP_SECRET
   ```
   More accounts: add `IG_ACCESS_TOKEN_2` up to `IG_ACCESS_TOKEN_5`.
3. **Test and deploy:** `npm test`, then `npm run deploy`.

Full guide: [instagram-mcp/README.md](instagram-mcp/README.md)

### Telegram

1. **Get api_id and api_hash:** at my.telegram.org, open **API development tools** and create an app.
2. **Log in once on your own computer:**
   ```bash
   cd telegram-mcp && npm install && npm run login   # prints your session string
   cp .env.example .env                             # fill TG_API_ID, TG_API_HASH, TG_SESSION, MCP_SECRET
   ```
   The session string works like a password for your whole Telegram account. Keep it only in `.env` or your server's secrets.
3. **Run it:** `npm test`, then `npm run start:local` and `cloudflared tunnel --url http://localhost:8787` to try it, or `docker compose up -d` with a named Cloudflare Tunnel to keep it always on.

Full guide, hosting options and Telegram's rules: [telegram-mcp/README.md](telegram-mcp/README.md)

### Add it to Claude

**claude.ai:** Customize, Connectors, Add custom connector. Use the URL `https://<your worker or tunnel address>/mcp/<MCP_SECRET>` with no sign in. Treat that whole URL like a password.

**Claude Code:**

```bash
claude mcp add --transport http x "https://<your worker address>/mcp" \
  --header "Authorization: Bearer <MCP_SECRET>"
```

Any other MCP client that supports Streamable HTTP works the same way. Then ask "check my X account" (it only reads) before you try a first post.

## Costs

* The Cloudflare Workers free plan covers X and Instagram.
* The X API is pay per use: about $0.015 per post and $0.20 for a post with a link (docs.x.com, December 2026). The X connector shows the estimated cost on every draft.
* The Instagram and Telegram APIs are free. An always on Telegram server can be a free tier VM or a few dollars a month.

## Safety notes

* Never commit `.dev.vars`, `.env`, tokens or your `MCP_SECRET`. The `.gitignore` files already exclude them.
* Each connector only acts on accounts whose keys you give it.
* Telegram watches unofficial clients for spam. Normal reading and a few messages you wrote are fine; bulk messaging is not. Read [Telegram's API terms](https://core.telegram.org/api/terms) before using it.

## License

MIT
