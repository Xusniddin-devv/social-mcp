// One time login. Run on your own computer: asks for your phone number, the
// code Telegram sends to your app, and your 2FA password if you have one, then
// prints the session string to put in TG_SESSION. Nothing is saved to disk.

import { TelegramClient } from "telegram";
import { Logger, LogLevel } from "telegram/extensions/Logger.js";
import { StringSession } from "telegram/sessions/index.js";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";

const rl = createInterface({ input: stdin, output: stdout });
const ask = async (q: string) => (await rl.question(q)).trim();

const apiId = Number(process.env.TG_API_ID || (await ask("api_id (from my.telegram.org): ")));
const apiHash = process.env.TG_API_HASH || (await ask("api_hash: "));

const client = new TelegramClient(new StringSession(""), apiId, apiHash, {
  connectionRetries: 5,
  deviceModel: "telegram-mcp",
  appVersion: "0.1.0",
  baseLogger: new Logger(LogLevel.ERROR),
});

await client.start({
  phoneNumber: () => ask("Phone number with country code, e.g. +998...: "),
  phoneCode: () => ask("Login code Telegram just sent to your Telegram app: "),
  password: () => ask("Two step verification password (input is visible, clear your terminal after): "),
  onError: (err) => console.error(`Telegram said: ${(err as any).errorMessage ?? err.message}`),
});

const me: any = await client.getMe();
const session = client.session.save() as unknown as string;
console.log(`\nSigned in as ${[me.firstName, me.lastName].filter(Boolean).join(" ")}${me.username ? ` (@${me.username})` : ""}.`);
console.log("\nYour TG_SESSION is the line below. It works like a password for your whole Telegram account:");
console.log("store it only as a secret on your server, never in git or a chat.\n");
console.log(session);
console.log("\nTo cut it off later: Telegram > Settings > Devices, end the session named telegram-mcp.");
await client.disconnect();
rl.close();
process.exit(0);
