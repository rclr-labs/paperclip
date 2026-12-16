/** Liters of product for a field: area in hectares times the rate in liters per hectare. */
export function computeDose(areaHa, litersPerHa) {
  if (areaHa < 0) throw new RangeError(`area must not be negative (got ${areaHa})`);
  if (litersPerHa < 0) throw new RangeError(`rate must not be negative (got ${litersPerHa})`);
  return areaHa * litersPerHa;
}
