import type { Request, Response } from "express";
import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import { enforceAccountStatus } from "../middleware/accountStatus.js";
import { supabaseAdmin } from "../lib/supabaseAdmin.js";
import { normalizeCompany, extractRows, type Company } from "../lib/companyNormalize.js";
import { ensureSubscriptionCreditState } from "../lib/ensureSubscription.js";

const router = Router();

// Intent mode on the AI Search page: the sentence goes to the intent-search
// n8n workflow, which returns companies only. Billed like Company Search,
// capped at 25: ceil(25/25) = 1 credit held, charged only if companies come
// back.
const INTENT_SEARCH_CAP = 25;
const WEBHOOK_TIMEOUT_MS = 150_000;

router.post("/hv/intent-search", requireAuth, enforceAccountStatus(), async (req: Request, res: Response) => {
  const webhookUrl = process.env["intent_search_webhook"];
  if (!webhookUrl) {
    return res.status(500).json({ error: "intent_search_webhook not configured" });
  }

  const body = (req.body ?? {}) as { sentence?: string };
  const sentence = typeof body.sentence === "string" ? body.sentence.trim().slice(0, 2000) : "";
  if (!sentence) {
    return res.status(400).json({ error: "Describe the companies you're looking for" });
  }

  const userId = req.user!.id;
  await ensureSubscriptionCreditState(userId, req.log);
  const creditsNeeded = Math.ceil(INTENT_SEARCH_CAP / 25);

  const { data: run, error: runError } = await supabaseAdmin
    .from("enrichment_runs")
    .insert({ user_id: userId, run_type: "company_search", status: "pending", requested_count: INTENT_SEARCH_CAP })
    .select("id")
    .single();
  if (runError || !run) {
    req.log.error({ err: runError }, "failed to create enrichment_run for intent search");
    return res.status(500).json({ error: "Could not start intent search" });
  }
  const runId = run.id as string;

  const { error: holdError } = await supabaseAdmin.rpc("fn_hold_credits", {
    p_user_id: userId,
    p_run_id: runId,
    p_amount: creditsNeeded,
  });
  if (holdError) {
    await supabaseAdmin
      .from("enrichment_runs")
      .update({ status: "failed", completed_at: new Date().toISOString() })
      .eq("id", runId);
    const insufficient = holdError.message?.includes("insufficient_credits");
    return res.status(insufficient ? 402 : 500).json({
      error: insufficient ? "Not enough credits for this search" : "Could not reserve credits",
    });
  }

  let companies: Company[] = [];
  let failed = false;
  try {
    const n8nRes = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sentence }),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    const bodyText = await n8nRes.text().catch(() => "");
    if (!n8nRes.ok) {
      req.log.error({ status: n8nRes.status, body: bodyText.slice(0, 500) }, "intent-search webhook returned non-2xx");
      failed = true;
    } else {
      // An empty 200 body is n8n's "no results" (the workflow ended before
      // its Respond-to-Webhook node) — zero companies, not a failure.
      const data: unknown = bodyText.trim() ? JSON.parse(bodyText) : [];
      companies = extractRows(data)
        .map((row) => normalizeCompany(row as Record<string, unknown>))
        .filter((c) => c.Company.length > 0)
        .slice(0, INTENT_SEARCH_CAP);
      if (companies.length === 0) {
        req.log.warn({ sentence, reply: bodyText.slice(0, 500) }, "intent-search returned no companies");
      }
    }
  } catch (err) {
    req.log.error({ err }, "intent-search webhook call failed");
    failed = true;
  }

  const { error: resolveError } = await supabaseAdmin.rpc("fn_resolve_run", {
    p_run_id: runId,
    p_outcome: failed ? "failed" : "completed",
    p_delivered_count: failed ? 0 : companies.length,
  });
  if (resolveError) {
    req.log.error({ err: resolveError }, "failed to resolve intent-search run");
  }

  if (failed) {
    return res.status(502).json({ error: "Intent search provider failed, credits released" });
  }
  return res.json({ companies });
});

export default router;
