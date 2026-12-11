# social-mcp

Three MCP servers you host yourself, so Claude can draft posts for X, Instagram and Telegram and publish them only after you approve the exact post.

No Zapier or other middleman. Each server talks to the platform's official API, and every secret stays in your own Cloudflare account or `.env` file, never in the code.

| Connector | What Claude can do | Runs on | Runtime dependencies |
| --- | --- | --- | --- |
| [x-mcp](x-mcp) | Read your profile and posts, draft single posts or threads with images or video, publish, delete | Cloudflare Workers, free plan | none |
| [instagram-mcp](instagram-mcp) | Draft photos, carousels, reels and stories on up to 5 accounts, publish, check limits | Cloudflare Workers, free plan | none |
| [telegram-mcp](telegram-mcp) | Read and search your chats, draft messages, send them as you | A small Node server (Docker) behind a Cloudflare Tunnel | GramJS |

## Approval is enforced by the server

The rule isn't just an instruction to Claude:

* Drafts can't be edited. A change means a new draft and a new yes.
* Publishing refuses unless `confirmed_by_user` is true.
* A draft is never published twice. An X thread that stops halfway (for example when credits run out) continues from the first post that isn't up yet.
* Telegram sends only when the text matches the draft word for word, and reading never marks messages as read.

## Status

* **Instagram:** live, running on two of my own accounts.
* **X and Telegram:** pass their offline tests against a fake X and a fake Telegram. Real world reports are welcome.

## Costs

* Cloudflare Workers free plan for X and Instagram.
* The X API is pay per use: about $0.015 per post and $0.20 for a post with a link (docs.x.com, December 2026). The X connector shows the estimated cost on every draft.
* Instagram and Telegram APIs are free.

Each folder has its own README with setup steps, limits and fixes for common errors.

## License

MIT
