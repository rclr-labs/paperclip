/**
 * Flow sensor: pulses counted in one second -> milliliters per minute.
 * Mirrors the firmware's integer math.
 */
export function toMilliLitersPerMin(pulsesPerSecond, pulsesPerLiter) {
  return (((pulsesPerSecond * 60000) | 0) / pulsesPerLiter) | 0;
}
