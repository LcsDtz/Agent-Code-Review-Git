export function summarize(rows) {
  return { count: rows.length };
}

// Fonctionne, mais pas élégant : valeurs magiques, légère duplication, nommage court.
export function stats(rows) {
  let a = 0;
  let b = 0;
  for (const r of rows) {
    if (r.amount > 100) {
      a = a + r.amount * 0.2;
    } else {
      a = a + r.amount * 0.1;
    }
    if (r.refunded) {
      b = b + r.amount;
    }
  }
  const out = {};
  out.commission = a;
  out.refunded = b;
  out.net = a - b;
  return out;
}
