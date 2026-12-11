# Notes for AI coding agents

This repo holds three independent MCP servers: `x-mcp`, `instagram-mcp` (Cloudflare Workers, TypeScript, no runtime dependencies) and `telegram-mcp` (Node, GramJS). Each folder has its own README with the full setup.

## When helping someone set this up

* Ask the person for every key, token, id and password. Never invent, guess or reuse values, and never use example values from the READMEs as real ones.
* Secrets go only into `wrangler secret put` (Workers) or `telegram-mcp/.env`. Never write them into `wrangler.jsonc`, source files, commits, logs or chat output.
* Never commit `.dev.vars`, `.env` or `dist/`.
* Ask before anything that costs money or acts on the internet for them: buying X API credits, `npm run deploy`, starting a Cloudflare Tunnel, `docker compose up`.
* Telegram login (`npm run login`) is interactive. The person types their phone number, login code and 2FA password themselves.
* After deploy, test with a read only tool. Do not create or publish posts or send messages as a test.

## When changing the code

* Keep the approval rule: publishing and sending must refuse unless `confirmed_by_user` is true, drafts stay immutable, and a draft can't be published twice.
* Keep X and Instagram free of runtime dependencies.
* Run `npm test` in the folder you changed. The tests run offline against fake APIs and cost nothing.
