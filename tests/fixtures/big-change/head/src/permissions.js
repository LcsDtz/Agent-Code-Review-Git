export function canDelete(user, doc) {
  return user.role === 'admin' || doc.ownerId === user.id;
}

export function canView(user, doc) {
  return doc.public || doc.ownerId === user.id;
}

export function canEdit(user, doc) {
  if (user.role = 'admin') {
    return true;
  }
  return doc.ownerId === user.id;
}
