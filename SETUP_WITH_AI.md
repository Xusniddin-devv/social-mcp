# Set it up with an AI coding agent

Paste the prompt below into Claude Code, or any coding agent that can run commands on your computer. It does the typing; you only create the accounts and paste your own keys when it asks.

What you'll still do yourself, because only you can:

* create the developer accounts (X, Meta, Telegram) and any payment for X API credits
* copy your keys and tokens from those dashboards
* log in to Cloudflare in your browser when `wrangler login` opens it
* type your Telegram login code and password into the login script

## The prompt

```text
Help me set up social-mcp (https://github.com/Xusniddin-devv/social-mcp), a set of
MCP servers that let an AI draft posts for X, Instagram and Telegram and publish
only after I approve them.

1. Clone the repo and read README.md, AGENTS.md and the README of each connector
   folder before doing anything else.
2. Ask me which connectors I want: X, Instagram, Telegram, or several.
3. For each one I pick, follow that folder's README step by step:
   - Tell me exactly which account or dashboard page I need and what to copy.
   - Wait for me to give you each key or token. Never invent, guess or reuse
     a value, and never print a secret back to me or write it into any file
     that git tracks.
   - Store secrets only with `npx wrangler secret put NAME` (X, Instagram) or in
     telegram-mcp/.env (Telegram). When you can, let me paste the value into the
     `wrangler secret put` prompt myself instead of passing it through you.
   - Create the Cloudflare KV namespace and paste its id into wrangler.jsonc.
   - Generate MCP_SECRET with `openssl rand -hex 32`.
   - Run `npm test` and show me the result before any deploy.
4. Ask me before every step that costs money, deploys, or reaches the internet
   on my behalf (buying X credits, `npm run deploy`, starting a tunnel).
5. After deploy, run one read only check (get_account, or list_chats for
   Telegram) and show me the result. Do not create or publish any post.
6. Finish by telling me the connector URL format to add in Claude, without
   printing my MCP_SECRET, and remind me to treat that URL like a password.
```

## If something fails

Each connector README has a "If something goes wrong" section with the common errors (401, 402, 403, expired tokens, Telegram flood waits). Point your agent at it.
