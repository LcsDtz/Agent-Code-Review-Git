function greet(user) {
  if (!user) {
    return 'Bonjour';
  }

  const name = user.name;
  return `Bonjour ${name} !`;
}

module.exports = { greet };
