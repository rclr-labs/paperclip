export function computeDose(areaHa, litersPerHa) {
  if (areaHa < 0 || litersPerHa < 0) throw new RangeError("negative");
  return areaHa * litersPerHa;
}
