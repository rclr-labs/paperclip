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

  /** Send every pending reading with `send(reading)`, oldest first; a failed send keeps it and the rest. */
  async flush(send) {
    while (this.items.length > 0) {
      await send(this.items[0]);
      this.items.shift();
    }
  }
}
