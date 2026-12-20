export function formatPrice(cents) {
  return (cents / 100).toFixed(2);
}

/** Somme les prix (en centimes) d'une liste de lignes de commande. */
export function orderTotal(lines) {
  let total = 0;
  for (const line of lines) {
    total += line.unitCents * line.quantity;
  }
  return total;
}

export function formatOrderTotal(lines) {
  return `${formatPrice(orderTotal(lines))} €`;
}
