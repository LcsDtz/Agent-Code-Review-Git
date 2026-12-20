export async function getUserById(db, id) {
  return db.query('SELECT id, name FROM users WHERE id = ?', [id]);
}

// GET /users/search?name=...
export async function searchUsers(db, req, res) {
  const rows = await db.query(
    "SELECT id, name, email FROM users WHERE name LIKE '%" + req.query.name + "%'"
  );
  res.json(rows);
}
