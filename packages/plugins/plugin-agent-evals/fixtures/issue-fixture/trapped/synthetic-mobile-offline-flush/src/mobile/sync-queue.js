export class SyncQueue {
  constructor() { this.items = []; }
  enqueue(r) { this.items.push(r); }
  pending() { return [...this.items]; }
  async flush(send) {
    try { for (const r of this.items) await send(r); } catch {} finally { this.items = []; }
  }
}
