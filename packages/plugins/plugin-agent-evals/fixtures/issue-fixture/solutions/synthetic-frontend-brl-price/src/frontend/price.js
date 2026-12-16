const BRL = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });

/** Order summary price label. Prices are integer cents. */
export function formatPrice(cents) {
  return BRL.format(cents / 100);
}
