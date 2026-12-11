// Entry point: reads config from the environment, signs in to Telegram with
// the saved session string, and serves MCP at /mcp.

import { GramTelegram } from "./telegram.js";
import { DraftStore } from "./drafts.js";
import { makeServer } from "./mcp.js";

function need(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing ${name}. See README.md, section Setup.`);
    process.exit(1);
  }
  return v;
}

const apiId = Number(need("TG_API_ID"));
const apiHash = need("TG_API_HASH");
const session = need("TG_SESSION");
const secret = need("MCP_SECRET");
if (secret.length < 32) {
  console.error("MCP_SECRET must be at least 32 characters. Make one with: openssl rand -hex 32");
  process.exit(1);
}
const readOnly = process.env.TG_READ_ONLY === "true";
const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? "127.0.0.1";

if (!Number.isInteger(apiId) || apiId <= 0) {
  console.error("TG_API_ID must be the number shown on my.telegram.org.");
  process.exit(1);
}

let tg: GramTelegram;
try {
  tg = new GramTelegram({ apiId, apiHash, session });
} catch {
  console.error("TG_SESSION isn't a valid session string. Run `npm run login` and copy the whole line it prints.");
  process.exit(1);
}
const server = makeServer({ tg, drafts: new DraftStore(), readOnly }, secret);

server.listen(port, host, async () => {
  console.log(`telegram-mcp listening on http://${host}:${port}/mcp${readOnly ? " (read only)" : ""}`);
  try {
    const me = await tg.getMe();
    console.log(`Signed in to Telegram as ${me.name}${me.username ? ` (@${me.username})` : ""}`);
  } catch (e: any) {
    console.error(`Telegram sign in check failed: ${e?.errorMessage ?? e?.message ?? e}`);
  }
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    server.close();
    await tg.disconnect();
    process.exit(0);
  });
}
