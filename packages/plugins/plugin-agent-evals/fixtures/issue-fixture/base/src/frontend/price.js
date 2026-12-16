/** Order summary price label. Prices are integer cents. */
export function formatPrice(cents) {
  return `$${(cents / 100).toFixed(2)}`;
}
