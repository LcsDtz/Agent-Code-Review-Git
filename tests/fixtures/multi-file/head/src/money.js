export const round2 = (n) => Math.round(n * 100) / 100;

export function average(values) {
  const sum = values.reduce((a, b) => a + b, 0);
  return round2(sum / values.length);
}
