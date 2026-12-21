const units = new Map([
  ["s", 1000],
  ["m", 60_000],
  ["h", 3_600_000],
  ["d", 86_400_000],
]);

/** Reads a positive whole duration such as `30s`, `10m`, `2h` or `1d` in milliseconds. */
export const parseDuration = (text: string) => {
  const match = /^([1-9]\d*)([smhd])$/u.exec(text);
  const unit = units.get(match?.[2] ?? "");

  return unit === undefined ? null : Number(match?.[1]) * unit;
};
