export interface Company {
  Company: string;
  Website: string;
  Location: string;
  Industry: string;
  Headcount: string;
  Phone: string;
  LinkedIn: string;
  /** Intent search only: project details, one line each. */
  Notes?: string[];
}

function pick(row: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    // n8n sends HEADCOUNT as a number, e.g. 313.
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return "";
}

// Shared by manual Company Search and AI Company Search — both receive rows
// from n8n in this same loose shape.
export function normalizeCompany(row: Record<string, unknown>): Company {
  return {
    Company: pick(row, "Company", "COMPANY", "company"),
    Website: pick(row, "Website", "WEBSITE", "website"),
    Location: pick(row, "Location", "LOCATION", "location"),
    Industry: pick(row, "Industry", "INDUSTRY", "industry"),
    Headcount: pick(row, "Headcount", "HEADCOUNT", "headcount"),
    Phone: pick(row, "Phone", "PHONE", "phone"),
    LinkedIn: pick(row, "LinkedIn", "LINKEDIN", "linkedin"),
    ...notesOf(row),
  };
}

// Only the intent-search workflow sends NOTES (a list of lines). Left off the
// object entirely when absent, so other searches' rows are unchanged.
function notesOf(row: Record<string, unknown>): { Notes?: string[] } {
  const raw = row.NOTES ?? row.Notes ?? row.notes;
  const notes = (Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [])
    .filter((n): n is string => typeof n === "string")
    .map((n) => n.trim())
    .filter(Boolean);
  return notes.length > 0 ? { Notes: notes } : {};
}

export function extractRows(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  const obj = data as Record<string, unknown>;
  if (Array.isArray(obj?.companies)) return obj.companies as unknown[];
  if (Array.isArray(obj?.data)) return obj.data as unknown[];
  return [];
}
