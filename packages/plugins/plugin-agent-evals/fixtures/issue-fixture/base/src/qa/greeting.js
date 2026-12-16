/** Operator greeting on the cab display. */
export function greeting(date = new Date()) {
  return date.getHours() < 12 ? "Bom dia" : "Boa tarde";
}
