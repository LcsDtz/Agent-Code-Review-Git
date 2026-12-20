function greet(u) {
  if (!u) return 'Bonjour';
  var n = u.name
  return 'Bonjour ' + n + ' !'
}
module.exports = { greet }
