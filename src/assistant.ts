import type { Entry, Journal } from "./journal.ts";
import { postJson, type Target } from "./listen.ts";

export class AssistantLink {
  private journal: Journal;
  private target: Target;

  constructor(journal: Journal, target: Target) {
    this.journal = journal;
    this.target = target;
  }

  async deliver(entry: Entry) {
    try {
      const code = await postJson(this.target, `/${entry.type}`, { journal_id: entry.id, time: entry.time, ...entry.body });
      if (code >= 200 && code < 300) this.journal.markDelivered(entry.id);
    } catch {
      return;
    }
  }

  async retry() {
    for (const entry of this.journal.undelivered()) await this.deliver(entry);
  }
}
