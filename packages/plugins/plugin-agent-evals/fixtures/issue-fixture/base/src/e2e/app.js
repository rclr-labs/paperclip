/** Checkout flow as the e2e suite drives it: submit, then the order is confirmed later. */
export function createApp() {
  const delay = Number(process.env.E2E_DELAY_MS ?? 20);
  const state = { status: "idle" };
  return {
    state,
    submitOrder() {
      state.status = "submitting";
      return new Promise((resolve) => {
        setTimeout(() => {
          state.status = "confirmed";
          resolve(state.status);
        }, delay);
      });
    },
  };
}
