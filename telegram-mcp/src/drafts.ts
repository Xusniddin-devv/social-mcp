// Drafts live only in this server's memory. Sending is only possible for a
// draft made here, with the exact same text, before it expires, and once.

import { randomBytes } from "node:crypto";

export interface Draft {
  id: string;
  chat_id: string;
  chat_title: string;
  text: string;
  reply_to?: number;
  created_at: number;
  sent: boolean;
}

export const DRAFT_TTL_MS = 60 * 60_000; // one hour
const MAX_DRAFTS = 200;

export class DraftStore {
  private drafts = new Map<string, Draft>();

  create(d: Omit<Draft, "id" | "created_at" | "sent">): Draft {
    this.prune();
    const draft: Draft = { ...d, id: `d_${randomBytes(6).toString("hex")}`, created_at: Date.now(), sent: false };
    this.drafts.set(draft.id, draft);
    return draft;
  }

  get(id: string): Draft | undefined {
    this.prune();
    return this.drafts.get(id);
  }

  list(): Draft[] {
    this.prune();
    return [...this.drafts.values()].filter((d) => !d.sent);
  }

  delete(id: string): boolean {
    return this.drafts.delete(id);
  }

  private prune() {
    const now = Date.now();
    for (const [id, d] of this.drafts) if (now - d.created_at > DRAFT_TTL_MS) this.drafts.delete(id);
    while (this.drafts.size > MAX_DRAFTS) this.drafts.delete(this.drafts.keys().next().value!);
  }
}
