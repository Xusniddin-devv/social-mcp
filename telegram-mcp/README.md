# telegram-mcp

Your own MCP server (a custom connector) that lets Claude read your Telegram chats and send messages from your own account, but only messages you approved word for word. It signs in as your Telegram user account through Telegram's official client API (MTProto), using the GramJS library. It is not a bot, so it sees the same chats you see.

## What Claude can do with it

| Tool | What it does |
| --- | --- |
| `get_me` | Which account the connector is signed in as |
| `list_chats` | Your chats in Telegram's order, with unread counts and the last message; filter by name, unread, or the Archive |
| `read_messages` | Latest messages in one chat, with paging back in time |
| `search_messages` | Search one chat, or all your chats, groups and channels at once |
| `draft_message` | Prepares a message for one chat without sending it; can also put it in that chat's input box in your Telegram apps |
| `list_drafts` / `discard_draft` | See or throw away unsent drafts |
| `send_draft` | Sends a draft as you |

Reading never marks messages as read and sends no read receipts or typing status.

### How sending is kept safe

Sending is always two steps, and the server enforces it, not just the instructions to Claude:

1. `draft_message` stores the recipient and the exact text on the server and returns a `draft_id`. Nothing is sent.
2. Claude shows you the recipient and the text. Only after you approve it can Claude call `send_draft`, which refuses unless:
   * `confirmed_by_user` is true,
   * the `draft_id` exists, is less than an hour old and hasn't been sent,
   * the `text` passed in is exactly the drafted text (any change needs a new draft and a new yes).

Each draft can be sent once. Text is sent as plain text, exactly as drafted, with no markdown conversion. Set `TG_READ_ONLY=true` to remove sending completely.

Drafts live in the server's memory, so a restart clears them.

## What Telegram requires, and the risks

* **Your own api_id and api_hash.** Free, from my.telegram.org, tied to your account. One pair is enough forever.
* **A one time login.** You run `npm run login` on your own computer, type your phone number, the code Telegram sends to your Telegram app, and your two step verification password if you have one. It prints a session string.
* **The session string is a master key.** Whoever has it can read and send everything in your Telegram account, without your code or password. Keep it only as a secret on the server, never in git, a chat or a screenshot. You can cut it off at any time in Telegram under Settings, Devices, by ending the session named `telegram-mcp`.
* **An always on process.** Telegram's client API keeps a live connection, so this runs as a small Node server, not a serverless function. See Hosting below.
* **Telegram's API Terms of Service** (core.telegram.org/api/terms) apply to apps built on your api_id. The parts that matter here: don't interfere with Telegram's basic functions (this server doesn't touch read status, online status or typing), don't act for the user without consent (hence the approval step), and don't use data from Telegram to train or fine tune AI models. If Telegram finds a breach it notifies the account and gives 10 days to fix it before revoking API access.
* **Account safety in practice.** Telegram watches unofficial clients for spam. Using this for normal reading and a few messages you wrote is ordinary use. Mass messaging, adding many people to groups, or messaging strangers in bulk is what gets accounts limited or banned. The server waits out short rate limits (under 20 seconds) and reports longer ones instead of retrying.
* **Two step verification** (Telegram, Settings, Privacy and Security) is worth turning on before you start, so a stolen login code alone can't take the account.

## Setup

You need Node 20.6 or newer on the computer where you do the login.

### 1. Get your api_id and api_hash

1. Open my.telegram.org and sign in with your phone number. The code arrives in your Telegram app, not by SMS.
2. Click **API development tools**.
3. Fill the form: App title (for example `My Claude connector`), Short name (5 to 32 letters or digits, for example `myclaude`), Platform **Desktop** or **Other**. URL and description can stay empty.
4. Click **Create application**. Copy **App api_id** (a number) and **App api_hash** (32 characters).

If the form only says "ERROR", turn off any VPN or proxy and try again, or try another browser. This is a known quirk of that page.

### 2. Install and log in (on your own computer)

```bash
cd telegram-mcp
npm install
npm run login
```

It asks for the api_id, api_hash, your phone number, the login code and, if set, your 2FA password, then prints your session string. Telegram will also show a "new login" notice in your apps; that's this login.

### 3. Configure

```bash
cp .env.example .env
openssl rand -hex 32      # makes the connector's own secret, copy it
```

Fill `.env` with `TG_API_ID`, `TG_API_HASH`, `TG_SESSION` and `MCP_SECRET`. `.env` is in `.gitignore`; keep it that way.

### 4. Test

```bash
npm test                  # offline test against a fake Telegram, no network needed
npm run start:local       # real run: prints "Signed in to Telegram as ..."
```

Quick check from another terminal (this only reads):

```bash
curl -s -X POST "http://127.0.0.1:8787/mcp/<MCP_SECRET>" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_chats","arguments":{"limit":5}}}'
```

## Hosting

Claude reaches the connector over the internet, so it needs a public https address. Cloudflare Tunnel gives one without opening any port, and it's free.

### Option A: try it on your own computer today

```bash
npm run start:local
cloudflared tunnel --url http://localhost:8787
```

`cloudflared` prints an address like `https://random-words.trycloudflare.com`. It works only while your computer and both commands are running, and the address changes every time, so use it to try things out.

### Option B: always on (recommended once you like it)

A small Linux server running Docker. Free choices are the Oracle Cloud Always Free VM or the Google Cloud e2-micro free tier (both ask for a card at signup), or any small VPS for a few dollars a month. 1 vCPU and 512 MB of RAM is plenty.

1. In the Cloudflare dashboard, open **Zero Trust**, then **Networks**, **Tunnels**, **Create a tunnel**, type Cloudflared. Copy the tunnel token it shows.
2. Under the tunnel's **Public hostname**, add a hostname on a domain whose DNS is on Cloudflare (for example `tg.yourdomain.dev`) with service `http://telegram-mcp:8787`.
3. On the server: copy this folder and your `.env`, add `TUNNEL_TOKEN=<token>` to `.env`, then:

```bash
docker compose up -d --build
docker compose logs -f telegram-mcp     # should say "Signed in to Telegram as ..."
```

The session string came from your own computer; using it from the server is fine. Telegram may show the server's location under Devices.

### Not Cloudflare Workers (for now)

Workers can run a Telegram client only inside a Durable Object that holds the connection, and the encryption work likely needs more CPU than the free plan allows per request, so it would mean Workers Paid (about 5 USD a month) and a rewrite of the Telegram part. The plain server above is simpler and can be free.

## Add it to Claude

In claude.ai go to **Customize > Connectors > Add custom connector**.

* **Name:** Telegram
* **URL:** `https://<your address>/mcp/<MCP_SECRET>`
* **Authentication:** No sign-in

The secret inside the URL is what keeps strangers out, so treat the whole URL like a password. If your dialog has a **Request headers** section, you can instead use the address ending in `/mcp` and add the header `Authorization` with the value `Bearer <MCP_SECRET>`.

For Claude Code:

```bash
claude mcp add --transport http telegram "https://<your address>/mcp" \
  --header "Authorization: Bearer <MCP_SECRET>"
```

## How it works

* `src/mcp.ts` speaks MCP over Streamable HTTP in stateless mode (each POST is one JSON-RPC message with a JSON reply), the same design as the Instagram connector. It checks the secret in constant time and refuses to start if `MCP_SECRET` is shorter than 32 characters.
* `src/telegram.ts` wraps GramJS: one long lived connection, a five minute cache of your chat list (which is also how chat ids turn into Telegram peers), and plain text sending.
* `src/tools.ts` defines the tools, checks input, enforces the draft then approve then send rule, and gives every Telegram call a 45 second limit. If a send times out, the draft is locked and you're told to check the chat first, so a retry can't double send.
* `src/drafts.ts` holds drafts in memory for one hour.
* `scripts/login.ts` is the one time login. It saves nothing to disk; it only prints the session string.

## If something goes wrong

* **"The Telegram session is not signed in"** or `AUTH_KEY_UNREGISTERED`: the session was ended (for example from Devices) or expired. Run `npm run login` again and replace `TG_SESSION`.
* **`FLOOD_WAIT` (wait N s):** Telegram's rate limit. Wait that long. Frequent ones mean the connector is being used too heavily.
* **"No chat with id ..." or "matches N chats":** call `list_chats` with a `query` and use the id it returns.
* **"Couldn't reach Telegram":** the server has no outbound internet, or a firewall blocks Telegram. Check `docker compose logs`.

## Ideas for later

* Read voice messages and photos (download and pass them to Claude).
* A daily digest routine: unread chats summarized each morning.
* Optional allowlist of chats that `send_draft` may send to.
