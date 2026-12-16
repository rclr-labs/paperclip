/**
 * Flow sensor: pulses counted in one second -> milliliters per minute.
 * Integer milliliters, rounded down; no 32-bit truncation.
 */
export function toMilliLitersPerMin(pulsesPerSecond, pulsesPerLiter) {
  return Math.floor((pulsesPerSecond * 60000) / pulsesPerLiter);
}
