import { useEffect, useState, type FormEvent, type KeyboardEvent } from "react";
import { useNavigate } from "react-router-dom";
import { Alert, Button, Spinner } from "react-bootstrap";
import {
  ArrowRight,
  Building,
  CheckCircleFill,
  ClockHistory,
  Coin,
  Funnel,
  People,
  Search,
  Stars,
  Table,
  X,
} from "react-bootstrap-icons";
import AppLayout from "../components/AppLayout";
import type { AiSearchHandoff, AiSearchSummaryData } from "../components/AiSearchSummary";
import { apiPost } from "../lib/api";
import { useSessionStorageState } from "../lib/useSessionStorageState";

const MAX_LENGTH = 2000;

const EXAMPLES = {
  companies: [
    "SaaS companies in Bangalore",
    "Construction companies in the United Kingdom with 11-200 employees",
    "50 logistics companies in Mumbai",
  ],
  people: [
    "Clinic owners in Mumbai",
    "HR heads at IT companies in Pune with 200+ employees",
    "100 UK construction companies with their decision-maker",
  ],
};

// Shown while the single /ai-search request runs. The server doesn't stream
// progress, so these advance on a timer that roughly matches how long each
// step usually takes; the last one stays active until the response lands.
const PROGRESS_STEPS = [
  { label: "Understanding your request", afterMs: 0 },
  { label: "Matching industries, locations and job titles", afterMs: 3000 },
  { label: "Finding companies", afterMs: 7000 },
  { label: "Finding people at those companies, if you asked for them", afterMs: 11000 },
];

// Intent mode: the sentence goes to the intent-search workflow, which returns
// companies only, so its results always open on Company Search.
type Mode = "ai" | "intent";

const INTENT_STEPS = [
  { label: "Reading your intent", afterMs: 0 },
  { label: "Finding companies that match it", afterMs: 4000 },
];

// The intent workflow finds companies by upcoming projects (new plants,
// expansions, project cost and status), so the examples ask for those.
const INTENT_EXAMPLES = [
  "Upcoming 10 Industrial Companies in Pune",
  "Companies building new manufacturing plants in Gujarat",
  "Automotive companies expanding production capacity in India",
  "Upcoming warehouse and logistics projects in Maharashtra",
  "Pharma companies setting up new facilities in Hyderabad",
];

const RECENT_KEY = "aiSearch.recent";
const MAX_RECENT = 5;

// Per-browser convenience only; wrapped because storage can be blocked.
function loadRecent(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string").slice(0, MAX_RECENT) : [];
  } catch {
    return [];
  }
}

function saveRecent(list: string[]) {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list));
  } catch {
    // Storage unavailable — recent searches just won't persist.
  }
}

interface AiSearchResponse {
  target: "companies" | "people";
  filters: AiSearchSummaryData["filters"];
  notes: string[];
  companies: unknown[];
  people: unknown[];
}

// One box for any request. The backend works out whether the user wants
// companies or people, searches companies first and then people at those
// companies, and the results open in the matching search page (so list
// saving, reveals and CSV export all work as usual).
export default function AiSearchPage() {
  const navigate = useNavigate();
  const [sentence, setSentence] = useSessionStorageState("aiSearch.sentence", "");
  const [mode, setMode] = useSessionStorageState<Mode>("aiSearch.mode", "ai");
  const steps = mode === "intent" ? INTENT_STEPS : PROGRESS_STEPS;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [step, setStep] = useState(0);
  const [recent, setRecent] = useState<string[]>(loadRecent);

  useEffect(() => {
    if (!loading) return;
    setStep(0);
    const timers = steps.slice(1).map((s, i) => window.setTimeout(() => setStep(i + 1), s.afterMs));
    return () => timers.forEach((t) => window.clearTimeout(t));
    // steps only changes with mode, and the toggle is disabled while loading.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading]);

  function rememberSearch(text: string) {
    const next = [text, ...recent.filter((r) => r !== text)].slice(0, MAX_RECENT);
    setRecent(next);
    saveRecent(next);
  }

  function clearRecent() {
    setRecent([]);
    saveRecent([]);
  }

  async function runSearch() {
    const text = sentence.trim();
    if (!text || loading) return;
    setLoading(true);
    setError(null);
    rememberSearch(text);
    if (mode === "intent") {
      await runIntentSearch(text);
      return;
    }
    try {
      const result = await apiPost<AiSearchResponse>("/api/hv/ai-search", { sentence: text });
      const summary: AiSearchSummaryData = { sentence: text, filters: result.filters, notes: result.notes };
      const state: AiSearchHandoff<unknown> = {
        aiResult: { rows: result.target === "people" ? result.people : result.companies, summary },
      };
      navigate(result.target === "people" ? "/people" : "/search", { state });
    } catch (err) {
      setError(err instanceof Error ? err.message : "AI search failed");
      setLoading(false);
    }
  }

  async function runIntentSearch(text: string) {
    try {
      const result = await apiPost<{ companies: unknown[] }>("/api/hv/intent-search", { sentence: text });
      if (result.companies.length === 0) {
        // Nothing was charged; staying here lets the user rephrase.
        setError("No companies matched that intent. Try describing it differently. No credits were charged.");
        setLoading(false);
        return;
      }
      const summary: AiSearchSummaryData = {
        sentence: text,
        filters: { companies: [], industries: [], locations: [], company_size: [], job_titles: [] },
        notes: [`Intent search: "${text}"`],
      };
      const state: AiSearchHandoff<unknown> = { aiResult: { rows: result.companies, summary } };
      navigate("/search", { state });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Intent search failed");
      setLoading(false);
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void runSearch();
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void runSearch();
    }
  }

  return (
    <AppLayout>
      <div className="ai-search-page py-4 px-3 px-md-4">
        <header className="ai-search-hero">
          <div className="ai-search-hero-icon">
            <Stars size={22} />
          </div>
          <h1 className="h3 mb-2">AI Search</h1>
          <p className="text-body-secondary mb-0">
            Describe the companies or people you want in your own words. We'll turn it into the right filters and run
            the search for you.
          </p>
        </header>

        <div className="ai-search-mode btn-group" role="group" aria-label="Search mode">
          <Button
            size="sm"
            variant={mode === "ai" ? "primary" : "outline-primary"}
            aria-pressed={mode === "ai"}
            disabled={loading}
            onClick={() => setMode("ai")}
          >
            <Stars className="me-1" /> AI Search
          </Button>
          <Button
            size="sm"
            variant={mode === "intent" ? "primary" : "outline-primary"}
            aria-pressed={mode === "intent"}
            disabled={loading}
            onClick={() => setMode("intent")}
          >
            <Building className="me-1" /> Intent based Search
          </Button>
        </div>

        <form onSubmit={handleSubmit} className={`ai-search-composer${loading ? " is-loading" : ""}`}>
          <label htmlFor="aiSearchSentence" className="visually-hidden">
            Describe what you're looking for
          </label>
          <textarea
            id="aiSearchSentence"
            className="ai-search-input"
            rows={4}
            maxLength={MAX_LENGTH}
            placeholder={
              mode === "intent"
                ? "e.g. Upcoming 10 Industrial Companies in Pune"
                : "e.g. Clinic owners in Mumbai, or 100 UK construction companies with their decision-maker"
            }
            value={sentence}
            onChange={(e) => setSentence(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={loading}
            autoFocus
          />
          <div className="ai-search-toolbar">
            <span className="small text-body-secondary d-none d-sm-inline">
              <kbd>Ctrl</kbd> + <kbd>Enter</kbd> to search
            </span>
            <div className="d-flex align-items-center gap-3 ms-auto">
              <span className="small text-body-secondary">
                {sentence.length}/{MAX_LENGTH}
              </span>
              {sentence && !loading && (
                <Button variant="link" size="sm" className="text-body-secondary p-0" onClick={() => setSentence("")}>
                  Clear
                </Button>
              )}
              <Button
                type="submit"
                disabled={!sentence.trim() || loading}
                className="d-inline-flex align-items-center gap-2"
              >
                {loading ? <Spinner size="sm" /> : <Search size={15} />}
                {loading ? "Searching…" : "Search"}
              </Button>
            </div>
          </div>
        </form>

        {error && (
          <Alert variant="danger" className="mt-3 mb-0" dismissible onClose={() => setError(null)}>
            {error}
          </Alert>
        )}

        {loading ? (
          <ol className="ai-search-progress" aria-live="polite">
            {steps.map((s, i) => (
              <li key={s.label} className={i < step ? "is-done" : i === step ? "is-active" : ""}>
                <span className="ai-search-progress-dot">
                  {i < step ? <CheckCircleFill size={16} /> : i === step ? <Spinner size="sm" /> : null}
                </span>
                {s.label}
              </li>
            ))}
            <li className="ai-search-progress-hint">Larger searches can take up to a minute.</li>
          </ol>
        ) : (
          <>
            {recent.length > 0 && (
              <section className="ai-search-section">
                <div className="ai-search-section-head">
                  <span>
                    <ClockHistory className="me-2" />
                    Recent searches
                  </span>
                  <Button variant="link" size="sm" className="p-0 text-body-secondary" onClick={clearRecent}>
                    <X size={16} /> Clear
                  </Button>
                </div>
                <div className="ai-search-chips">
                  {recent.map((r) => (
                    <button key={r} type="button" className="ai-search-chip" onClick={() => setSentence(r)} title={r}>
                      {r}
                    </button>
                  ))}
                </div>
              </section>
            )}

            <section className="ai-search-section">
              <div className="ai-search-section-head">
                <span>Try an example</span>
              </div>
              {mode === "intent" ? (
                <div className="ai-search-chips">
                  {INTENT_EXAMPLES.map((ex) => (
                    <button key={ex} type="button" className="ai-search-chip" onClick={() => setSentence(ex)}>
                      {ex}
                    </button>
                  ))}
                </div>
              ) : (
              <div className="ai-search-examples">
                <div>
                  <div className="ai-search-example-label">
                    <Building className="me-2" /> Find companies
                  </div>
                  <div className="ai-search-chips">
                    {EXAMPLES.companies.map((ex) => (
                      <button key={ex} type="button" className="ai-search-chip" onClick={() => setSentence(ex)}>
                        {ex}
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <div className="ai-search-example-label">
                    <People className="me-2" /> Find people
                  </div>
                  <div className="ai-search-chips">
                    {EXAMPLES.people.map((ex) => (
                      <button key={ex} type="button" className="ai-search-chip" onClick={() => setSentence(ex)}>
                        {ex}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
              )}
            </section>

            <section className="ai-search-info">
              <div className="ai-search-steps">
                <div className="ai-search-step">
                  <div className="ai-search-step-icon">
                    <Stars size={18} />
                  </div>
                  <div>
                    <div className="fw-semibold small">1. Describe it</div>
                    <div className="small text-body-secondary">Industry, location, size, roles, how many: any order.</div>
                  </div>
                </div>
                <ArrowRight className="ai-search-step-arrow" />
                <div className="ai-search-step">
                  <div className="ai-search-step-icon">
                    <Funnel size={18} />
                  </div>
                  <div>
                    <div className="fw-semibold small">2. We build the filters</div>
                    <div className="small text-body-secondary">Matched to exact database values, shown with results.</div>
                  </div>
                </div>
                <ArrowRight className="ai-search-step-arrow" />
                <div className="ai-search-step">
                  <div className="ai-search-step-icon">
                    <Table size={18} />
                  </div>
                  <div>
                    <div className="fw-semibold small">3. Get your list</div>
                    <div className="small text-body-secondary">Reveal emails and phones, save to a list, export CSV.</div>
                  </div>
                </div>
              </div>

              <div className="ai-search-pricing">
                <div className="fw-semibold small mb-2 d-flex align-items-center gap-2">
                  <Coin /> Credits
                </div>
                <dl className="mb-0 small">
                  <div>
                    <dt>Companies</dt>
                    <dd>1 credit per 25 found</dd>
                  </div>
                  <div>
                    <dt>People</dt>
                    <dd>1 per 25 companies + 1 per 25 people (min. 2)</dd>
                  </div>
                  <div>
                    <dt>Results</dt>
                    <dd>Up to 100 per search (25 if you don't say)</dd>
                  </div>
                </dl>
                <div className="small text-body-secondary mt-2">Nothing is charged if nothing is found.</div>
              </div>
            </section>
          </>
        )}
      </div>
    </AppLayout>
  );
}
