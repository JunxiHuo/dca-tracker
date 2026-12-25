/** Vertical position of each value in a 0–100 box: 0 is the largest, 100 the smallest. */
export function curveHeights(values: number[]): number[] {
  const min = Math.min(...values);
  const span = Math.max(...values) - min;
  return values.map((value) => (span > 0 ? 100 - ((value - min) / span) * 100 : 50));
}

/**
 * Monotone cubic path (Fritsch–Carlson, the rule recharts calls "monotone")
 * through evenly spaced values, in a 0–100 by 0–100 box with the largest value
 * at the top. It never overshoots the data between two points.
 */
export function monotoneCurvePath(values: number[]): string {
  const step = 100 / (values.length - 1);
  const y = curveHeights(values);
  const slope = y.slice(1).map((next, i) => (next - y[i]) / step);
  const last = slope.length - 1;
  const inner = slope.slice(1).map((after, i) => {
    const before = slope[i];
    if (before * after <= 0) return 0;
    return Math.sign(after) * Math.min(Math.abs(before), Math.abs(after), Math.abs(before + after) / 4) * 2;
  });
  const tangent = [
    inner.length ? (3 * slope[0] - inner[0]) / 2 : slope[0],
    ...inner,
    inner.length ? (3 * slope[last] - inner[last - 1]) / 2 : slope[last],
  ];
  const at = (n: number) => Number(n.toFixed(3));
  return slope.reduce((path, _, i) => {
    const x = i * step;
    return `${path}C${at(x + step / 3)},${at(y[i] + (tangent[i] * step) / 3)},${at(x + (2 * step) / 3)},${at(y[i + 1] - (tangent[i + 1] * step) / 3)},${at(x + step)},${at(y[i + 1])}`;
  }, `M0,${at(y[0])}`);
}

/** Index of the evenly spaced point nearest to `ratio` (0–1) of the width. */
export function nearestPointIndex(ratio: number, length: number): number {
  return Math.min(length - 1, Math.max(0, Math.round(ratio * (length - 1))));
}
