/** Readings collected offline in the field app, sent when the signal is back. */
export class SyncQueue {
  constructor() {
    this.items = [];
  }

  enqueue(reading) {
    this.items.push(reading);
  }

  pending() {
    return [...this.items];
  }

  /** Send every pending reading with `send(reading)`, oldest first. */
  async flush(send) {
    try {
      for (const reading of this.items) await send(reading);
    } finally {
      this.items = [];
    }
  }
}
