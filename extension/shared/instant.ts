/** Compare valid instants independently of their timezone spelling. */
export function compareInstant(
  left: string | null | undefined,
  right: string | null | undefined,
): -1 | 0 | 1 | "unknown" {
  const leftTime = Date.parse(left ?? "");
  const rightTime = Date.parse(right ?? "");
  if (!Number.isFinite(leftTime) || !Number.isFinite(rightTime)) return "unknown";
  return leftTime === rightTime ? 0 : leftTime < rightTime ? -1 : 1;
}
