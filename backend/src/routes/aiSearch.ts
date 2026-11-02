import type { Request, Response } from "express";
import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import { enforceAccountStatus } from "../middleware/accountStatus.js";
import { supabaseAdmin } from "../lib/supabaseAdmin.js";
import { normalizePerson, type Person } from "../lib/revealFlow.js";
import { normalizeCompany, extractRows, type Company } from "../lib/companyNormalize.js";
import { ensureSubscriptionCreditState } from "../lib/ensureSubscription.js";
import { normalizeDomain } from "../lib/domain.js";
import { interpretSearch, lookupNamedCompanies, type AiSearchFilters } from "../lib/aiSearch.js";

const router = Router();

// Honors the count the user asks for, up to Company Search's own maximum;
// 25 when none is given. Priced like the manual searches: ceil(count/25)
// credits held per search step, ceil(delivered/25) charged, the rest
// released. People mode runs (and bills) both steps.
const AI_DEFAULT_COUNT = 25;
const AI_MAX_COUNT = 100;
// People mode looks up companies first, then people at those companies:
// - "100 companies with their decision-maker": exactly that many companies,
//   1 person each.
// - "50 HR heads": at least 25 companies (so a title filter that misses at
//   many companies still fills the list), up to 3 people each.
const PEOPLE_MODE_MIN_COMPANIES = 25;
const PEOPLE_PER_COMPANY = 3;
const WEBHOOK_TIMEOUT_MS = 150_000;
const PEOPLE_RETRY_DELAY_MS = 2000;

class ProviderError extends Error {}

// Calls one of the manual-search n8n webhooks. An empty 200 body is a valid
// zero-results answer (see companySearch.ts); anything non-2xx or
// unparseable is a provider failure.
async function callSearchWebhook(envKey: string, payload: object): Promise<{ data: unknown; raw: string }> {
  const url = process.env[envKey];
  if (!url) throw new ProviderError(`${envKey} not configured`);
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
  });
  const bodyText = await res.text().catch(() => "");
  if (!res.ok) throw new ProviderError(`${envKey} returned ${res.status}: ${bodyText.slice(0, 300)}`);
  return { data: bodyText.trim() ? JSON.parse(bodyText) : [], raw: bodyText };
}

// n8n answers some bad inputs with [{"message": "..."}] instead of rows
// (see peopleSearch.ts) — collected so the user sees the reason instead of
// a silent "no results".
function providerMessages(rows: unknown[]): string[] {
  return rows
    .map((row) => (row && typeof row === "object" ? (row as Record<string, unknown>).message : undefined))
    .filter((m): m is string => typeof m === "string" && m.trim().length > 0);
}

function personRows(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  const obj = data as Record<string, unknown>;
  if (Array.isArray(obj?.people)) return obj.people as unknown[];
  if (Array.isArray(obj?.data)) return obj.data as unknown[];
  return [];
}

async function searchCompanies(filters: AiSearchFilters, count: number): Promise<Company[]> {
  const { data } = await callSearchWebhook("get-companies_webhook", {
    industries: filters.industries,
    locations: filters.locations,
    company_size: filters.company_size,
    company_count: count,
  });
  return extractRows(data)
    .map((row) => normalizeCompany(row as Record<string, unknown>))
    .filter((c) => c.Company.length > 0)
    .slice(0, count);
}

class InsufficientCreditsError extends Error {}

// Creates an enrichment run and holds its credits — the same two steps every
// manual search route does. Marks the run failed if the hold doesn't go
// through.
async function startRun(
  userId: string,
  runType: "company_search" | "people_search",
  requestedCount: number,
  credits: number,
): Promise<string> {
  const { data: run, error: runError } = await supabaseAdmin
    .from("enrichment_runs")
    .insert({ user_id: userId, run_type: runType, status: "pending", requested_count: requestedCount })
    .select("id")
    .single();
  if (runError || !run) throw runError ?? new Error("enrichment_run insert returned no row");
  const runId = run.id as string;

  const { error: holdError } = await supabaseAdmin.rpc("fn_hold_credits", {
    p_user_id: userId,
    p_run_id: runId,
    p_amount: credits,
  });
  if (holdError) {
    await supabaseAdmin
      .from("enrichment_runs")
      .update({ status: "failed", completed_at: new Date().toISOString() })
      .eq("id", runId);
    if (holdError.message?.includes("insufficient_credits")) throw new InsufficientCreditsError();
    throw holdError;
  }
  return runId;
}

// Charges ceil(delivered / 25) of the run's hold and releases the rest.
async function resolveRun(req: Request, runId: string, outcome: "completed" | "failed", delivered: number) {
  const { error } = await supabaseAdmin.rpc("fn_resolve_run", {
    p_run_id: runId,
    p_outcome: outcome,
    p_delivered_count: delivered,
  });
  if (error) req.log.error({ err: error, runId }, "failed to resolve ai-search run");
}

router.post("/hv/ai-search", requireAuth, enforceAccountStatus(), async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { sentence?: string };
  const sentence = typeof body.sentence === "string" ? body.sentence.trim().slice(0, 2000) : "";
  if (!sentence) {
    return res.status(400).json({ error: "Describe what you're looking for" });
  }

  const userId = req.user!.id;
  await ensureSubscriptionCreditState(userId, req.log);

  // Cheap balance pre-check (the 1-credit minimum) before spending on the
  // LLM, so a zero-credit account can't run interpretations for free. The
  // full amount is checked once the AI has decided what to run, and the
  // real, atomic gate is fn_hold_credits.
  const { data: wallet } = await supabaseAdmin
    .from("credit_wallets")
    .select("available_balance")
    .eq("user_id", userId)
    .maybeSingle();
  if (!wallet || Number(wallet.available_balance) < 1) {
    return res.status(402).json({ error: "Not enough credits for this search" });
  }

  let filters: AiSearchFilters;
  try {
    filters = await interpretSearch(sentence);
  } catch (err) {
    req.log.error({ err }, "ai-search interpretation failed");
    return res.status(502).json({ error: "AI couldn't read that request right now. Please try again." });
  }
  req.log.info({ sentence, filters }, "ai-search interpreted");

  // Stops before any run or credit hold, so the user stays on AI Search and
  // isn't charged for a search they never really asked for.
  if (!filters.has_criteria) {
    return res.status(422).json({
      error:
        "We couldn't find a search in that. Try naming an industry, location or job title, like \"SaaS companies in Bangalore\" or \"HR managers in Pune\".",
    });
  }

  const requested = filters.requested_count && filters.requested_count > 0 ? filters.requested_count : AI_DEFAULT_COUNT;
  const limit = Math.min(requested, AI_MAX_COUNT);
  const peopleMode = filters.target === "people";
  // People mode runs both searches and is billed for both, exactly like a
  // user running Company Search and then People Search by hand: one
  // company_search run plus one people_search run, each held and charged on
  // its own (ceil(found / 25)), so the minimum is 2 credits.
  const namedCount = filters.company_names.length + filters.company_domains.length;
  const companyCount = namedCount > 0
    ? namedCount
    : peopleMode
    ? Math.min(filters.count_is_companies ? limit : Math.max(limit, PEOPLE_MODE_MIN_COMPANIES), AI_MAX_COUNT)
    : limit;
  const companyCredits = Math.ceil(companyCount / 25);
  const peopleCredits = peopleMode ? Math.ceil(limit / 25) : 0;
  const totalCredits = companyCredits + peopleCredits;
  const notEnoughMessage = peopleMode
    ? `Not enough credits: this search needs up to ${totalCredits} credits (${companyCredits} for companies + ${peopleCredits} for people). Ask for fewer results or top up.`
    : `Not enough credits: ${limit} results need up to ${companyCredits} credit${companyCredits === 1 ? "" : "s"}. Ask for fewer results or top up.`;

  // Friendlier than finding out halfway through the two holds below.
  const { data: walletNow } = await supabaseAdmin
    .from("credit_wallets")
    .select("available_balance")
    .eq("user_id", userId)
    .maybeSingle();
  if (!walletNow || Number(walletNow.available_balance) < totalCredits) {
    return res.status(402).json({ error: notEnoughMessage });
  }

  let companyRunId: string;
  let peopleRunId: string | null = null;
  try {
    companyRunId = await startRun(userId, "company_search", companyCount, companyCredits);
    if (peopleMode) {
      try {
        peopleRunId = await startRun(userId, "people_search", limit, peopleCredits);
      } catch (err) {
        // Two holds aren't one transaction — give the first one back.
        await resolveRun(req, companyRunId, "failed", 0);
        throw err;
      }
    }
  } catch (err) {
    if (err instanceof InsufficientCreditsError) {
      return res.status(402).json({ error: notEnoughMessage });
    }
    req.log.error({ err }, "failed to start ai-search runs");
    return res.status(500).json({ error: "Could not start AI search" });
  }

  const notes = [...filters.notes];
  if (requested > AI_MAX_COUNT) {
    notes.push(`AI search returns up to ${AI_MAX_COUNT} results per search, so we searched for ${AI_MAX_COUNT}.`);
  }

  let companies: Company[] = [];
  let people: Person[] = [];
  let failed = false;
  let showCompaniesInstead = false;

  try {
    companies =
      namedCount > 0
        ? await lookupNamedCompanies(filters.company_names, filters.company_domains)
        : await searchCompanies(filters, companyCount);
    if (companies.length === 0) {
      req.log.warn({ filters }, "ai-search company step returned no companies");
    }
    if (peopleMode) {
      // Company API first, then People Search on those companies' domains:
      // "100 companies with their decision-maker" -> 1 person each,
      // "50 HR heads" -> up to 3 each.
      const domains = Array.from(new Set(companies.map((c) => normalizeDomain(c.Website)).filter(Boolean)));
      // Named companies share the whole count: "HR managers at Infosys and
      // TCS" should fill the list from those two, not stop at 3 each.
      const perCompany =
        namedCount > 0
          ? Math.ceil(limit / Math.max(domains.length, 1))
          : filters.count_is_companies
            ? 1
            : PEOPLE_PER_COMPANY;
      const messages: string[] = [];
      const callPeople = (locations: string[]) =>
        callSearchWebhook("get-people_webhook", {
          domains,
          job_titles: filters.job_titles,
          locations,
          count_per_company: perCompany,
        });
      const searchPeople = async (locations: string[]) => {
        let { data, raw } = await callPeople(locations);
        let rows = personRows(data);
        // The people workflow intermittently answers with only blank
        // placeholder rows ({"FULL NAME": "", …}) when its Prospeo call
        // fails, and the very same request succeeds moments later. Blank
        // rows aren't a real "no matches" (that comes back empty), so retry
        // once after a short pause. Failed Prospeo calls aren't billed.
        const onlyBlankRows =
          rows.length > 0 &&
          providerMessages(rows).length === 0 &&
          rows.every((row) => !normalizePerson(row as Record<string, unknown>)["FULL NAME"]);
        if (onlyBlankRows) {
          req.log.warn({ reply: raw.slice(0, 300) }, "ai-search people step returned blank rows, retrying");
          await new Promise((resolve) => setTimeout(resolve, PEOPLE_RETRY_DELAY_MS));
          ({ data, raw } = await callPeople(locations));
          rows = personRows(data);
        }
        messages.push(...providerMessages(rows));
        const found = rows
          .map((row) => normalizePerson(row as Record<string, unknown>))
          .filter((p) => p["FULL NAME"].length > 0)
          .slice(0, limit);
        if (found.length === 0) {
          req.log.warn(
            { domains: domains.length, job_titles: filters.job_titles, locations, reply: raw.slice(0, 500) },
            "ai-search people step returned no people",
          );
        }
        return found;
      };

      // People must be filtered by location too, or a big company found for
      // "Pune" (IBM) returns its staff anywhere in the world. The exact
      // location is tried first ("Pune, India" works). Some cities match no
      // one because Prospeo files people by neighbourhood ("Kurla,
      // Maharashtra" rather than Mumbai); then the country is used instead,
      // which still keeps out other countries. An empty Prospeo search isn't
      // billed, so the retry costs nothing.
      if (domains.length > 0) {
        people = await searchPeople(filters.locations);
        const countries = Array.from(
          new Set(filters.locations.map((l) => l.split(",").pop()!.trim()).filter(Boolean)),
        );
        const broader = countries.join(",") !== filters.locations.join(",");
        if (people.length === 0 && broader) {
          people = await searchPeople(countries);
          if (people.length > 0) {
            notes.push(
              `No matching people are listed in ${filters.locations.join(", ")} itself, so these are people at those companies elsewhere in ${countries.join(", ")}.`,
            );
          }
        }
      }
      if (companies.length > 0 && people.length === 0) {
        // The companies are real results (n8n found them), so they're shown
        // rather than discarded behind an empty people list.
        showCompaniesInstead = true;
        const where = filters.locations.join(", ");
        notes.push(
          messages.length > 0
            ? `People search couldn't run: ${Array.from(new Set(messages)).join("; ")}. Showing the ${companies.length} companies found.`
            : `Found ${companies.length} companies, but no people with those job titles in ${where}. Showing the companies: select them and click "Search the people" to try other titles.`,
        );
      }
    }
  } catch (err) {
    req.log.error({ err }, "ai-search provider call failed");
    failed = true;
  }

  // A failure in either step releases both holds — the user got nothing.
  // Otherwise each step is charged for what it delivered: the companies are
  // always shown (as people's company details, or as the list itself when
  // no people were found).
  const outcome = failed ? "failed" : "completed";
  await resolveRun(req, companyRunId, outcome, failed ? 0 : companies.length);
  if (peopleRunId) {
    await resolveRun(req, peopleRunId, outcome, failed ? 0 : people.length);
  }

  if (failed) {
    return res.status(502).json({ error: "Search provider failed, credits released" });
  }

  // Never widen a named-company search into unrelated companies. Nothing was
  // delivered, so the holds above were released in full.
  if (namedCount > 0 && companies.length === 0) {
    const asked = [...filters.company_names, ...filters.company_domains].join(", ");
    return res.status(404).json({
      error: `We couldn't find ${asked}. Check the spelling or try the company's website, like "people at infosys.com". No credits were charged.`,
    });
  }

  if (namedCount > 1 && companies.length < namedCount) {
    notes.push(`Found ${companies.length} of the ${namedCount} companies you named: ${companies.map((c) => c.Company).join(", ")}.`);
  }

  return res.json({
    target: showCompaniesInstead ? "companies" : filters.target,
    filters: {
      companies: [...filters.company_names, ...filters.company_domains],
      industries: filters.industries,
      locations: filters.locations,
      company_size: filters.company_size,
      job_titles: filters.job_titles,
    },
    notes,
    companies,
    people,
  });
});

export default router;
