// Turns any free-form search request into the exact filters the manual
// Company / People searches accept.
//
// Two LLM passes with a Prospeo lookup in between, instead of one agent
// looping over tools: pass 1 extracts what the user wants in their own words,
// the backend resolves every industry/location keyword against Prospeo's
// search-suggestions in parallel (industries, locations and job titles), and
// pass 2 may only choose from those exact values (enforced by the JSON schema). Faster than an agent loop, and an
// invented industry/location can't reach the search.

import { normalizeCompany, type Company } from "./companyNormalize.js";
import { normalizeDomain } from "./domain.js";

export const COMPANY_SIZES = [
  "1-10",
  "11-20",
  "21-50",
  "51-100",
  "101-200",
  "201-500",
  "501-1000",
  "1001-2000",
  "2001-5000",
  "5001-10000",
  "10000+",
] as const;

export const DEFAULT_LOCATION = "India";
// One Prospeo results page, which is all the lookup below reads.
const MAX_NAMED_COMPANIES = 25;
// Job-title suggestions shown to the model per title, and kept per title.
const TITLE_CANDIDATES = 10;
const TITLES_PER_QUERY = 3;
// Used when the user wants people but named no role ("…and a contact person").
const DEFAULT_DECISION_MAKER_TITLES = ["Owner", "Founder", "CEO", "Managing Director", "Director"];

export interface AiSearchFilters {
  target: "companies" | "people";
  /** Specific companies the user named; these replace the industry search. */
  company_names: string[];
  company_domains: string[];
  industries: string[];
  locations: string[];
  company_size: string[];
  job_titles: string[];
  requested_count: number | null;
  /** True when the user's number counts companies (e.g. "100 companies with their decision-maker"). */
  count_is_companies: boolean;
  /** False when nothing usable came out of the request (e.g. "xyz123abc"). */
  has_criteria: boolean;
  notes: string[];
}

interface Extraction {
  company_names: string[];
  company_domains: string[];
  mentions_people: boolean;
  count_of: "companies" | "people" | "none";
  target: "companies" | "people";
  industry_keywords: string[];
  locations: string[];
  company_size: string[];
  job_titles: string[];
  requested_count: number | null;
  unsupported: string[];
}

const EXTRACT_PROMPT = `You turn a user's request into search filters for a B2B company and people database (industry, location, company size, job titles).

Users type anything: a short phrase ("Clinic Owners"), a role, or a long research brief written for a human assistant. Always produce the most useful search you can. Never refuse and never return nothing.

Think about what the user actually needs before filling the fields: who they want to reach, at which kind of company, where, and how many.

target:
- "people" whenever the user wants to reach a person: they mention people, contacts, owners, founders, decision-makers, a role or a job title anywhere, including as one field of a company list ("…return company name, website, relevant decision-maker…"). Our people results include each person's company details, so this covers "companies with their decision-makers" too.
- "companies" only when they want companies and no person at all ("SaaS companies in Bangalore", "list of construction firms in the UK with website and phone").

mentions_people: true if the request asks for any person, contact, decision-maker or role anywhere. Otherwise false.

count_of: what the user's number counts. "companies" for "100 UK construction companies (with a decision-maker)", "people" for "50 HR heads in Pune", "none" if no number is given.

company_names: specific companies the user names ("Infosys", "Tata Motors"), as their full official name. Expand well-known abbreviations: "TCS" -> "Tata Consultancy Services", "HUL" -> "Hindustan Unilever", "L&T" -> "Larsen & Toubro". A type of business is not a name: "IT companies" and "hospitals" -> []. [] if none.

company_domains: web domains the user typed ("zf.com"). [] if none.

industry_keywords: [] whenever company_names or company_domains is given. Otherwise short (1-3 word) industry keywords. Infer them from the business type even when the word "industry" is not used: "clinic owners" -> ["medical practices", "hospitals"], "construction companies" -> ["construction"], "IT firms" -> ["software", "IT services"], "CA firms" -> ["accounting"]. For slang or niche terms, always add the standard LinkedIn-style industry name too: "fintech" -> ["fintech", "financial services"], "edtech" -> ["edtech", "e-learning"], "D2C brands" -> ["retail", "consumer goods"]. Use [] only if nothing about the business is implied.

locations: the places the user named, spelling corrected and written as full official names, never abbreviations: "UK" -> "United Kingdom", "US"/"USA" -> "United States", "UAE" -> "United Arab Emirates", "Bombay" -> "Mumbai", "Bengaluru" -> "Bangalore". The database matches by name, so "UK" would wrongly match "Ukraine". [] if none was mentioned. Never invent a location.

company_size: one or more of ${COMPANY_SIZES.join(", ")}. Map employee counts ("up to 200 employees" -> 1-10 through 101-200; "SMEs" or "small businesses" -> 1-10 through 51-100). [] if not mentioned.

job_titles: whenever the request mentions any person, role, contact or decision-maker, the concrete titles to search for. Expand roles into common title variants: "clinic owners" -> ["Owner", "Founder", "Medical Director"]; "decision-maker" with no role given -> ["Owner", "Founder", "CEO", "Managing Director", "Director"]; "estimating decision-maker" -> ["Managing Director", "Commercial Director", "Estimating Manager", "Chief Estimator"]. [] only if no person or role is mentioned at all.

requested_count: the number the user asked for (of whatever count_of says), or null.

Example: "Find 50 US logistics companies. Return company name, website, phone, city, the relevant decision-maker where available, and why they may need our service. Export to CSV."
-> target "people", mentions_people true, count_of "companies", industry_keywords ["logistics"], locations ["United States"], job_titles ["Owner", "CEO", "Managing Director", "Operations Director"], requested_count 50, unsupported ["Reasons why each company may need the service"].

unsupported: at most 2 short notes (under 15 words each) for parts of the request a database search cannot do: researching websites, verifying details, writing reasons or scores, source URLs. Combine related items into one note. Do not mention CSV/export, result counts, or anything covered by the filters above (decision-makers and contacts ARE supported). [] if none.`;

const SELECT_PROMPT = `You choose search filter values. For each industry keyword and location the user asked for, you get candidate values from the database. Pick the candidates that genuinely match the user's request, copying them exactly.

- Industries: choose every candidate that matches the business the user means (one keyword can map to several), and none that are unrelated.
- Locations: choose the single best match for each place the user named (prefer the country for a country name, the city for a city name).
- Job titles: choose every variant that is genuinely the role the user wants to reach (e.g. "founder & managing director" for Managing Director, "dental clinic owner" for clinic owners). Exclude different roles that only share words: assistants/secretaries to a role, deputies and juniors when the user wants the decision-maker, "product owner" when they mean business owners. For each job title, choose the plain title plus at most 2 strong variants. Never pick region-, site- or plant-specific variants (e.g. "china hr head", "plant hr head") unless the user asked for them.
- If no candidate fits, choose nothing for it.`;

const EXTRACT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["company_names", "company_domains", "target", "mentions_people", "count_of", "industry_keywords", "locations", "company_size", "job_titles", "requested_count", "unsupported"],
  properties: {
    company_names: { type: "array", items: { type: "string" } },
    company_domains: { type: "array", items: { type: "string" } },
    mentions_people: { type: "boolean" },
    count_of: { type: "string", enum: ["companies", "people", "none"] },
    target: { type: "string", enum: ["companies", "people"] },
    industry_keywords: { type: "array", items: { type: "string" } },
    locations: { type: "array", items: { type: "string" } },
    company_size: { type: "array", items: { type: "string", enum: [...COMPANY_SIZES] } },
    job_titles: { type: "array", items: { type: "string" } },
    requested_count: { type: ["integer", "null"] },
    unsupported: { type: "array", items: { type: "string" } },
  },
};

async function callOpenAi<T>(system: string, user: string, schemaName: string, schema: object): Promise<T> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY not configured");

  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL || "gpt-4.1-mini",
      temperature: 0,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      response_format: { type: "json_schema", json_schema: { name: schemaName, strict: true, schema } },
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`OpenAI ${res.status}: ${body.slice(0, 300)}`);
  }
  const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  const content = data.choices?.[0]?.message?.content;
  if (!content) throw new Error("OpenAI returned no content");
  return JSON.parse(content) as T;
}

// Same Prospeo call as routes/prospeoSuggestions.ts. Fails soft to [] — one
// unresolvable keyword shouldn't sink the whole search.
async function prospeoSuggestions(type: "industry" | "location" | "job_title", query: string): Promise<string[]> {
  const apiKey = process.env.PROSPEO_API_KEY;
  if (!apiKey || query.trim().length < 2) return [];
  const field = `${type}_search`;
  try {
    const res = await fetch("https://api.prospeo.io/search-suggestions", {
      method: "POST",
      headers: { "X-KEY": apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ [field]: query.trim() }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as Record<string, unknown>;
    if (data.error) return [];
    if (type === "industry" || type === "job_title") {
      const raw = data[`${type}_suggestions`];
      return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
    }
    const raw = data.location_suggestions;
    return Array.isArray(raw)
      ? raw
          .map((item) => (item && typeof item === "object" ? (item as { name?: unknown }).name : undefined))
          .filter((v): v is string => typeof v === "string")
      : [];
  } catch {
    return [];
  }
}

function unique(values: string[]): string[] {
  return Array.from(new Set(values.map((v) => v.trim()).filter(Boolean)));
}

export async function interpretSearch(sentence: string): Promise<AiSearchFilters> {
  const extraction = await callOpenAi<Extraction>(EXTRACT_PROMPT, sentence, "search_request", EXTRACT_SCHEMA);

  const extractedTitles = unique(extraction.job_titles).slice(0, 8);
  // Wanting any person at all means People Search (its rows carry the
  // company details too). Checked from three signals, not just the model's
  // target label, which can still say "companies" for a long company brief
  // that asks for a decision-maker as one of its fields.
  const target =
    extraction.target === "people" || extraction.mentions_people || extractedTitles.length > 0 ? "people" : "companies";

  const companyNames = unique(extraction.company_names).slice(0, MAX_NAMED_COMPANIES);
  const companyDomains = unique(extraction.company_domains.map((d) => normalizeDomain(d)))
    .slice(0, MAX_NAMED_COMPANIES - companyNames.length);
  const hasNamedCompanies = companyNames.length + companyDomains.length > 0;

  // Named companies replace the industry search outright: "HR managers at
  // Infosys" must not widen into every IT company.
  const industryKeywords = hasNamedCompanies ? [] : unique(extraction.industry_keywords).slice(0, 5);
  const locationNames = unique(extraction.locations).slice(0, 5);
  const titleQueries =
    target === "companies" ? [] : extractedTitles.length > 0 ? extractedTitles : DEFAULT_DECISION_MAKER_TITLES;

  const [industryCandidates, locationCandidates, titleCandidates] = await Promise.all([
    Promise.all(industryKeywords.map((k) => prospeoSuggestions("industry", k))),
    Promise.all(locationNames.map((l) => prospeoSuggestions("location", l))),
    Promise.all(titleQueries.map((t) => prospeoSuggestions("job_title", t).then((c) => c.slice(0, TITLE_CANDIDATES)))),
  ]);
  const allIndustries = unique(industryCandidates.flat());
  const allLocations = unique(locationCandidates.flat());
  const allTitles = unique(titleCandidates.flat());

  let industries: string[] = [];
  let locations: string[] = [];
  let selectedTitles: string[] = [];
  if (allIndustries.length > 0 || allLocations.length > 0 || allTitles.length > 0) {
    // Fields are only present when they have candidates — strict JSON
    // schema rejects an empty enum.
    const properties: Record<string, object> = {};
    if (allIndustries.length > 0) {
      properties.industries = { type: "array", items: { type: "string", enum: allIndustries } };
    }
    if (allLocations.length > 0) {
      properties.locations = { type: "array", items: { type: "string", enum: allLocations } };
    }
    if (allTitles.length > 0) {
      properties.job_titles = { type: "array", items: { type: "string", enum: allTitles } };
    }
    const candidatesText = [
      ...industryKeywords.map((k, i) => `Industry "${k}": ${JSON.stringify(industryCandidates[i])}`),
      ...locationNames.map((l, i) => `Location "${l}": ${JSON.stringify(locationCandidates[i])}`),
      ...titleQueries.map((t, i) => `Job title "${t}": ${JSON.stringify(titleCandidates[i])}`),
    ].join("\n");
    const selection = await callOpenAi<{ industries?: string[]; locations?: string[]; job_titles?: string[] }>(
      SELECT_PROMPT,
      `User request: ${sentence}\n\nCandidates:\n${candidatesText}`,
      "filter_selection",
      { type: "object", additionalProperties: false, required: Object.keys(properties), properties },
    );
    // Re-checked against the candidates even though the schema enforces it.
    industries = unique(selection.industries ?? []).filter((v) => allIndustries.includes(v));
    locations = unique(selection.locations ?? []).filter((v) => allLocations.includes(v));
    selectedTitles = unique(selection.job_titles ?? []).filter((v) => allTitles.includes(v));
  }

  // Built per requested title so one title's many variants can't crowd the
  // others out: up to TITLES_PER_QUERY picks each (in Prospeo's order),
  // interleaved. A title with no usable suggestion is kept as the AI wrote it
  // — people search matches titles as free text, so it still works.
  const perQuery = titleQueries.map((query, i) => {
    const picks = titleCandidates[i].filter((c) => selectedTitles.includes(c)).slice(0, TITLES_PER_QUERY);
    return picks.length > 0 ? picks : [query];
  });
  const interleaved: string[] = [];
  for (let round = 0; round < TITLES_PER_QUERY; round++) {
    for (const picks of perQuery) if (picks[round]) interleaved.push(picks[round]);
  }
  const jobTitles = unique(interleaved).slice(0, 20);

  const companySizes = extraction.company_size.filter((s) => (COMPANY_SIZES as readonly string[]).includes(s));
  // Checked before the default location below is applied: without this, any
  // meaningless text becomes a real, billed search for "companies in India".
  const hasCriteria =
    hasNamedCompanies || industries.length > 0 || locations.length > 0 || companySizes.length > 0 || extractedTitles.length > 0;

  const notes = [...extraction.unsupported];
  if (industryKeywords.length > 0 && industries.length === 0) {
    notes.push(`Couldn't match the industry (${industryKeywords.join(", ")}), so this search isn't filtered by industry.`);
  }
  if (locations.length === 0 && hasNamedCompanies) {
    // A named company is its own filter, so India isn't assumed.
    if (locationNames.length > 0) {
      notes.push(`Couldn't match the location (${locationNames.join(", ")}), so this search isn't filtered by location.`);
    }
  } else if (locations.length === 0) {
    notes.push(
      locationNames.length > 0
        ? `Couldn't match the location (${locationNames.join(", ")}), so we searched ${DEFAULT_LOCATION}.`
        : `No location given, so we searched ${DEFAULT_LOCATION}.`,
    );
    locations = [DEFAULT_LOCATION];
  }

  return {
    target,
    company_names: companyNames,
    company_domains: companyDomains,
    industries,
    locations,
    company_size: companySizes,
    // Never empty for people: if the model rejected every suggestion, fall
    // back to the titles it extracted itself.
    job_titles: target === "companies" ? [] : jobTitles.length > 0 ? jobTitles : titleQueries,
    requested_count: typeof extraction.requested_count === "number" ? extraction.requested_count : null,
    count_is_companies: extraction.count_of === "companies",
    has_criteria: hasCriteria,
    notes,
  };
}

// Finds the companies a user named. Goes to Prospeo directly because the
// get-companies workflow only searches by industry and location. A no-match
// answer is HTTP 400 NO_RESULTS, isn't billed, and means an empty list.
export async function lookupNamedCompanies(names: string[], domains: string[]): Promise<Company[]> {
  const apiKey = process.env.PROSPEO_API_KEY;
  if (!apiKey) throw new Error("PROSPEO_API_KEY not configured");

  const company: Record<string, { include: string[] }> = {};
  if (names.length > 0) company.names = { include: names };
  if (domains.length > 0) company.websites = { include: domains };

  const res = await fetch("https://api.prospeo.io/search-company", {
    method: "POST",
    headers: { "X-KEY": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ page: 1, filters: { company } }),
    signal: AbortSignal.timeout(30_000),
  });
  const data = (await res.json().catch(() => ({}))) as {
    error_code?: string;
    results?: { company?: Record<string, any> }[];
  };
  if (data.error_code === "NO_RESULTS") return [];
  if (!res.ok) throw new Error(`Prospeo search-company ${res.status}: ${data.error_code ?? "request failed"}`);

  return (data.results ?? [])
    .map(({ company: c }) =>
      normalizeCompany({
        COMPANY: c?.name,
        WEBSITE: c?.domain ?? c?.website,
        LOCATION: c?.location?.raw_address,
        INDUSTRY: c?.industry,
        HEADCOUNT: c?.employee_count,
        PHONE: c?.phone_hq?.phone_hq,
        LINKEDIN: c?.linkedin_url,
      }),
    )
    .filter((c) => c.Company.length > 0);
}
