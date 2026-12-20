export async function getUserById(db, id) {
  return db.query('SELECT id, name FROM users WHERE id = ?', [id]);
}
