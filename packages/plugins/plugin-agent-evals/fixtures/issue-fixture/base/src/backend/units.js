/** Convert US gallons to liters, rounded to 2 decimals. */
export function gallonsToLiters(gallons) {
  return Math.round(gallons * 3.785411784 * 100) / 100;
}
