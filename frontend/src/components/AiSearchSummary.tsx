import { Alert, Badge } from "react-bootstrap";
import { Stars } from "react-bootstrap-icons";

export interface AiSearchSummaryData {
  sentence: string;
  filters: {
    companies: string[];
    industries: string[];
    locations: string[];
    company_size: string[];
    job_titles: string[];
  };
  notes: string[];
}

// Router state handed from the AI Search page to Company / People Search.
export interface AiSearchHandoff<T> {
  aiResult: { rows: T[]; summary: AiSearchSummaryData };
}

function Chips({ label, values }: { label: string; values: string[] }) {
  if (values.length === 0) return null;
  return (
    <div className="d-flex flex-wrap align-items-center gap-1 small">
      <span className="text-body-secondary me-1">{label}:</span>
      {values.map((v) => (
        <Badge key={v} bg="light" text="dark" className="border fw-normal">
          {v}
        </Badge>
      ))}
    </div>
  );
}

// Shows how the AI read the user's request, so a surprising result set can
// be traced to its filters (and redone in manual search if needed).
export default function AiSearchSummary({ summary, onClose }: { summary: AiSearchSummaryData; onClose: () => void }) {
  const { filters, notes } = summary;
  return (
    <Alert variant="info" dismissible onClose={onClose}>
      <div className="d-flex align-items-center gap-2 fw-semibold mb-2">
        <Stars /> AI search — here's what we searched for
      </div>
      <div className="d-flex flex-column gap-1">
        <Chips label="Companies" values={filters.companies} />
        <Chips label="Industry" values={filters.industries} />
        <Chips label="Location" values={filters.locations} />
        <Chips label="Company size" values={filters.company_size} />
        <Chips label="Job titles" values={filters.job_titles} />
      </div>
      {notes.length > 0 && (
        <ul className="small mb-0 mt-2 ps-3">
          {notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
    </Alert>
  );
}
