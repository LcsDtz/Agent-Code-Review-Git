export function slugify(text) {
  return text.toLowerCase().trim().replace(/\s+/g, '-');
}

export function uniqueSlug(text, existing) {
  const base = slugify(text);
  let candidate = base;
  let n = 2;
  while (existing.has(candidate)) {
    candidate = `${base}-${n}`;
    n++;
  }
  return candidate;
}
