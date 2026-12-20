export async function listOrders(db) {
  return db.query('SELECT id, customer_id, total FROM orders ORDER BY id DESC LIMIT 500');
}
