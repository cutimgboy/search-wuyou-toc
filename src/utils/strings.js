function normalizeNonEmptyString(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text || null;
}

module.exports = {
  normalizeNonEmptyString
};
