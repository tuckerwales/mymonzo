/** Format an amount in minor units, e.g. formatMoney(-1234, "GBP") => "-£12.34". */
export function formatMoney(minorUnits: number, currency: string): string {
  const fmt = new Intl.NumberFormat("en-GB", { style: "currency", currency });
  const digits = fmt.resolvedOptions().maximumFractionDigits ?? 2;
  return fmt.format(minorUnits / 10 ** digits);
}

/** Parse "12.34" or "12" (major units) into pence. Rejects more than 2 decimal places. */
export function parseMajorUnits(input: string): number {
  if (!/^\d+(\.\d{1,2})?$/.test(input.trim())) throw new RangeError(`Invalid amount: ${input}`);
  const [whole, frac = ""] = input.trim().split(".");
  return Number(whole) * 100 + Number(frac.padEnd(2, "0"));
}
