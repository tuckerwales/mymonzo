import { parseCsv } from "./csv.js";

/** Source tag stored on imported rows, and the marker inside their `raw` JSON. */
export const IMPORT_SOURCE = "import";
export const EXPORT_FORMAT = "monzo_export";

/**
 * A transaction read from Monzo's CSV export: the "auto-export" Google Sheet (download the
 * transactions tab as CSV) or the CSV export from the Monzo app.
 */
export interface ImportedTransaction {
  id: string;
  /** UTC instant, from the export's UK-local Date and Time. */
  created: string;
  amount: number;
  currency: string;
  localAmount: number | null;
  localCurrency: string | null;
  counterpartyName: string;
  description: string;
  category: string;
  notes: string;
  isPotTransfer: boolean;
  potName: string | null;
  /** The original row, keyed by column name. */
  row: Record<string, string>;
}

export interface ParseResult {
  transactions: ImportedTransaction[];
  errors: Array<{ line: number; message: string }>;
  /** Rows that were not transactions (blank lines, the header). */
  skipped: number;
}

const REQUIRED = ["Transaction ID", "Date", "Time", "Name", "Category", "Currency"];

/** Minor units per currency: 2 for GBP, 0 for JPY, and so on. */
function currencyDigits(currency: string): number {
  try {
    return new Intl.NumberFormat("en-GB", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

/** Exact decimal string ("-1,234.5") to integer minor units, without floating point rounding. */
export function toMinorUnits(value: string, digits: number): number {
  const v = value.trim().replace(/[,£$€\s]/g, "").replace(/^\((.*)\)$/, "-$1");
  const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(v);
  if (!m || (m[2] === "" && !m[3])) throw new Error(`not an amount: "${value}"`);
  const frac = (m[3] ?? "").padEnd(digits, "0");
  if (frac.length > digits && /[1-9]/.test(frac.slice(digits))) throw new Error(`too many decimal places: "${value}"`);
  const minor = Number(m[2] || "0") * 10 ** digits + Number(frac.slice(0, digits) || "0");
  return m[1] === "-" ? -minor : minor;
}

/** UTC offset of Europe/London at a given instant, in ms (0 in winter, 3600000 in summer). */
function londonOffsetMs(utcMs: number): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London", hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(new Date(utcMs)).map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour!, +parts.minute!, +parts.second!);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** "27/07/2018" + "06:26:13" (UK local time) to an ISO UTC timestamp. Also accepts YYYY-MM-DD. */
export function ukLocalToUtc(date: string, time: string): string {
  let y: number, mo: number, d: number;
  const uk = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(date.trim());
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(date.trim());
  if (uk) [d, mo, y] = [+uk[1]!, +uk[2]!, +uk[3]!];
  else if (iso) [y, mo, d] = [+iso[1]!, +iso[2]!, +iso[3]!];
  else throw new Error(`unrecognised date "${date}"`);
  const t = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(time.trim() || "00:00:00");
  if (!t) throw new Error(`unrecognised time "${time}"`);
  const wall = Date.UTC(y, mo - 1, d, +t[1]!, +t[2]!, +(t[3] ?? 0));
  const check = new Date(wall);
  if (Number.isNaN(wall) || check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
    throw new Error(`invalid date "${date}"`);
  }
  // Subtract London's offset; re-check once so times near a clock change land correctly.
  let utc = wall - londonOffsetMs(wall);
  utc = wall - londonOffsetMs(utc);
  return new Date(utc).toISOString();
}

/** "Eating out" -> "eating_out", matching the API's category ids. */
export function categoryId(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
}

/** Parse the CSV text of a Monzo export. Rows that cannot be read are reported, not fatal. */
export function parseMonzoExport(text: string): ParseResult {
  const rows = parseCsv(text);
  const headerIndex = rows.findIndex((r) => r.includes("Transaction ID") && r.includes("Date"));
  if (headerIndex < 0) {
    throw new Error("This doesn't look like a Monzo export: no row with \"Transaction ID\" and \"Date\" columns.");
  }
  const header = rows[headerIndex]!.map((h) => h.trim());
  const missing = REQUIRED.filter((c) => !header.includes(c));
  const hasAmount = header.includes("Amount") || (header.includes("Money Out") && header.includes("Money In"));
  if (missing.length || !hasAmount) {
    throw new Error(`The export is missing columns: ${[...missing, ...(hasAmount ? [] : ["Amount"])].join(", ")}`);
  }

  const result: ParseResult = { transactions: [], errors: [], skipped: headerIndex + 1 };
  const seen = new Set<string>();
  for (let i = headerIndex + 1; i < rows.length; i++) {
    const cells = rows[i]!;
    if (cells.every((c) => c.trim() === "")) {
      result.skipped++;
      continue;
    }
    const row: Record<string, string> = {};
    header.forEach((h, j) => (row[h] = (cells[j] ?? "").trim()));
    const line = i + 1;
    try {
      const id = row["Transaction ID"]!;
      if (!/^tx_[A-Za-z0-9]+$/.test(id)) throw new Error(`unexpected transaction id "${id}"`);
      if (seen.has(id)) throw new Error(`duplicate transaction id ${id}`);
      seen.add(id);
      const currency = (row.Currency || "GBP").toUpperCase();
      const digits = currencyDigits(currency);
      const amount = row.Amount !== undefined && row.Amount !== ""
        ? toMinorUnits(row.Amount, digits)
        : toMinorUnits(row["Money In"] || "0", digits) + toMinorUnits(row["Money Out"] || "0", digits) * (row["Money Out"]?.startsWith("-") ? 1 : -1);
      const localCurrency = row["Local currency"]?.toUpperCase() || null;
      const localAmount = row["Local amount"] && localCurrency ? toMinorUnits(row["Local amount"], currencyDigits(localCurrency)) : null;
      const type = (row.Type ?? "").toLowerCase();
      result.transactions.push({
        id,
        created: ukLocalToUtc(row.Date!, row.Time ?? ""),
        amount,
        currency,
        localAmount,
        localCurrency,
        counterpartyName: row.Name || row.Description || "",
        description: row.Description ?? "",
        category: categoryId(row.Category ?? ""),
        notes: row["Notes and #tags"] ?? "",
        isPotTransfer: type === "pot transfer",
        potName: row["Pot name"] || null,
        row,
      });
    } catch (err) {
      result.errors.push({ line, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}
