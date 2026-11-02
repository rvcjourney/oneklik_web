import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Alert, Badge, Button, ButtonGroup, Card, Col, Container, ProgressBar, Row, Spinner, Table } from "react-bootstrap";
import { CreditCard } from "react-bootstrap-icons";
import AppLayout from "../components/AppLayout";
import { useAuth } from "../lib/AuthProvider";
import { supabase } from "../lib/supabaseClient";

interface Wallet {
  available_balance: number;
  held_balance: number;
  lifetime_purchased: number;
  lifetime_consumed: number;
}

// One row of fn_wallet_transactions (0026): a search or reveal run's charges
// summed into one line, with a balance that follows from the row before it.
// credit_ledger.balance_after can't be shown directly: it records the balance
// while a batch's credits were still on hold, so visible rows don't add up.
interface WalletRow {
  id: string;
  type: "deduct" | "purchase" | "promo_grant" | "admin_adjustment" | "expiry";
  amount: number;
  entries: number;
  run_type: string | null;
  created_at: string;
  balance_after: number;
}

type Filter = "all" | "credit" | "debit";

const PAGE_SIZE = 20;

// enrichment_runs.run_type — the only thing that actually distinguishes
// *what* a deduct was for; reason_code alone doesn't (company_search and
// people_search share the same 'company_search_delivered' reason_code).
const RUN_TYPE_LABELS: Record<string, string> = {
  company_search: "Company search",
  people_search: "People search",
  email_enrich: "Email reveal",
  mobile_enrich: "Mobile reveal",
  email_template: "Email template",
};

function describe(row: WalletRow): string {
  switch (row.type) {
    case "deduct": {
      const label = (row.run_type && RUN_TYPE_LABELS[row.run_type]) || "Credits used";
      return row.entries > 1 ? `${label} (${row.entries} found)` : label;
    }
    case "purchase":
      return "Monthly plan purchase";
    case "promo_grant":
      return "Free credits";
    case "admin_adjustment":
      return "Admin adjustment";
    case "expiry":
      return "Credits expired";
  }
}

export default function WalletPage() {
  const { user } = useAuth();
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [rows, setRows] = useState<WalletRow[]>([]);
  const [page, setPage] = useState(0);
  const [hasNextPage, setHasNextPage] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [loadingWallet, setLoadingWallet] = useState(true);
  const [loadingRows, setLoadingRows] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!user) return;
    let active = true;
    setLoadingWallet(true);
    supabase
      .from("credit_wallets")
      .select("available_balance, held_balance, lifetime_purchased, lifetime_consumed")
      .eq("user_id", user.id)
      .maybeSingle()
      .then(({ data, error: err }) => {
        if (!active) return;
        if (err) setError(err.message);
        setWallet(data);
        setLoadingWallet(false);
      });
    return () => {
      active = false;
    };
  }, [user]);

  useEffect(() => {
    if (!user) return;
    let active = true;
    setLoadingRows(true);

    // One extra row tells us whether a next page exists.
    supabase
      .rpc("fn_wallet_transactions", {
        p_direction: filter,
        p_limit: PAGE_SIZE + 1,
        p_offset: page * PAGE_SIZE,
      })
      .then(({ data, error: err }) => {
        if (!active) return;
        if (err) {
          setError(err.message);
          setLoadingRows(false);
          return;
        }
        const fetched = (data ?? []) as WalletRow[];
        setHasNextPage(fetched.length > PAGE_SIZE);
        setRows(fetched.slice(0, PAGE_SIZE));
        setLoadingRows(false);
      });

    return () => {
      active = false;
    };
  }, [user, page, filter]);

  const totalEverGranted = wallet
    ? wallet.available_balance + wallet.held_balance + wallet.lifetime_consumed
    : 0;
  const consumedPct = totalEverGranted > 0 ? Math.round((wallet!.lifetime_consumed / totalEverGranted) * 100) : 0;

  return (
    <AppLayout>
      <Container fluid className="py-4 px-3 px-md-4">
        <div className="d-flex align-items-center justify-content-between mb-4">
          <h1 className="h4 mb-0 text-primary">Wallet</h1>
          <Link to="/buy-credits" className="btn btn-primary btn-sm d-inline-flex align-items-center gap-2">
            <CreditCard size={16} />
            View plans
          </Link>
        </div>

        {error && (
          <Alert variant="danger" dismissible onClose={() => setError(null)}>
            {error}
          </Alert>
        )}

        {loadingWallet ? (
          <div className="text-center py-5">
            <Spinner animation="border" variant="primary" />
          </div>
        ) : (
          <>
            <Row className="g-3 mb-4">
              <Col xs={6} md={3}>
                <Card className="shadow-sm h-100">
                  <Card.Body>
                    <div className="text-body-secondary small">Available</div>
                    <div className="h4 mb-0">{wallet?.available_balance ?? 0}</div>
                  </Card.Body>
                </Card>
              </Col>
              <Col xs={6} md={3}>
                <Card className="shadow-sm h-100">
                  <Card.Body>
                    <div className="text-body-secondary small">Held (in progress)</div>
                    <div className="h4 mb-0">{wallet?.held_balance ?? 0}</div>
                  </Card.Body>
                </Card>
              </Col>
              <Col xs={6} md={3}>
                <Card className="shadow-sm h-100">
                  <Card.Body>
                    <div className="text-body-secondary small">Lifetime purchased</div>
                    <div className="h4 mb-0">{wallet?.lifetime_purchased ?? 0}</div>
                  </Card.Body>
                </Card>
              </Col>
              <Col xs={6} md={3}>
                <Card className="shadow-sm h-100">
                  <Card.Body>
                    <div className="text-body-secondary small">Lifetime consumed</div>
                    <div className="h4 mb-0">{wallet?.lifetime_consumed ?? 0}</div>
                  </Card.Body>
                </Card>
              </Col>
            </Row>

            <Card className="shadow-sm mb-4">
              <Card.Body>
                <div className="d-flex justify-content-between small mb-1">
                  <span>Credits used</span>
                  <span>
                    {wallet?.lifetime_consumed ?? 0} of {totalEverGranted}
                  </span>
                </div>
                <ProgressBar now={consumedPct} label={`${consumedPct}%`} />
              </Card.Body>
            </Card>
          </>
        )}

        <Card className="shadow-sm">
          <Card.Body>
            <div className="d-flex align-items-center justify-content-between mb-3">
              <h2 className="h6 mb-0">Transaction history</h2>
              <ButtonGroup size="sm">
                <Button
                  variant={filter === "all" ? "primary" : "outline-primary"}
                  onClick={() => {
                    setFilter("all");
                    setPage(0);
                  }}
                >
                  All
                </Button>
                <Button
                  variant={filter === "credit" ? "primary" : "outline-primary"}
                  onClick={() => {
                    setFilter("credit");
                    setPage(0);
                  }}
                >
                  Credit
                </Button>
                <Button
                  variant={filter === "debit" ? "primary" : "outline-primary"}
                  onClick={() => {
                    setFilter("debit");
                    setPage(0);
                  }}
                >
                  Debit
                </Button>
              </ButtonGroup>
            </div>

            {(wallet?.held_balance ?? 0) > 0 && (
              <p className="text-body-secondary small">
                Balance after includes {wallet?.held_balance} credits held for work in progress.
              </p>
            )}

            {loadingRows ? (
              <div className="text-center py-4">
                <Spinner animation="border" size="sm" />
              </div>
            ) : rows.length === 0 ? (
              <p className="text-body-secondary small mb-0">No transactions yet.</p>
            ) : (
              <div className="table-responsive">
                <Table hover size="sm" className="align-middle">
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Type</th>
                      <th>Description</th>
                      <th className="text-end">Amount</th>
                      <th className="text-end">Balance after</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => {
                      const isCredit = row.amount >= 0;
                      return (
                        <tr key={row.id}>
                          <td>{new Date(row.created_at).toLocaleString()}</td>
                          <td>
                            <Badge bg={isCredit ? "success" : "danger"}>{isCredit ? "Credit" : "Debit"}</Badge>
                          </td>
                          <td>{describe(row)}</td>
                          <td className="text-end">{row.amount > 0 ? `+${row.amount}` : row.amount}</td>
                          <td className="text-end">{row.balance_after}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </Table>
              </div>
            )}

            <div className="d-flex justify-content-end gap-2 mt-3">
              <Button
                variant="outline-secondary"
                size="sm"
                disabled={page === 0 || loadingRows}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
              >
                Previous
              </Button>
              <Button
                variant="outline-secondary"
                size="sm"
                disabled={!hasNextPage || loadingRows}
                onClick={() => setPage((p) => p + 1)}
              >
                Next
              </Button>
            </div>
          </Card.Body>
        </Card>
      </Container>
    </AppLayout>
  );
}
