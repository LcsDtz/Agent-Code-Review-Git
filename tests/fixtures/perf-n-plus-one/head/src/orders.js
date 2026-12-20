export async function listOrders(db) {
  return db.query('SELECT id, customer_id, total FROM orders ORDER BY id DESC LIMIT 500');
}

export async function listOrdersWithCustomer(db) {
  const orders = await listOrders(db);
  const result = [];
  for (const order of orders) {
    const [customer] = await db.query('SELECT name, email FROM customers WHERE id = ?', [order.customer_id]);
    result.push({ ...order, customer });
  }
  return result;
}
