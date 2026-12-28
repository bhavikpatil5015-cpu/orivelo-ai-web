import { useSignal } from "./realtime";
import { useState, useEffect } from "react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { api } from "@/lib/cloud";

type Run = { id: string; kind: string; created_at: string; status: string };
type Step = { task_id: string; step: number; label: string; result: string };

function statusPill(status: string) {
  if (status === "done") return "pill pill-success";
  if (status === "failed") return "pill pill-danger";
  if (status === "cancelled") return "pill pill-warning";
  return "pill pill-accent";
}

export function History({
  user,
  refresh = 0,
}: {
  user: string;
  refresh?: number;
}) {
  const runsRevision = useSignal(user, "runs");
  const [items, setItems] = useState<Run[]>([]);
  const [events, setEvents] = useState<Step[]>([]);
  const [page, setPage] = useState(0);
  const [error, setError] = useState("");
  const [confirmErase, setConfirmErase] = useState(false);
  const [erasing, setErasing] = useState(false);

  useEffect(() => {
    let live = true;
    api(user, "records?table=history&page=" + page)
      .then(([runs, steps]: [Run[], Step[]]) => {
        if (live) {
          setItems(runs);
          setEvents(steps);
        }
      })
      .catch(() => {
        if (live) setError("History unavailable.");
      });
    return () => {
      live = false;
    };
  }, [user, page, refresh, runsRevision]);

  return (
    <details className="card task-panel">
      <summary>Agent run history ({items.length})</summary>
      {error && (
        <p role="alert" style={{ color: "var(--danger)", fontSize: 12.5 }}>
          {error}
        </p>
      )}
      <div style={{ margin: "10px 0" }}>
        <Button
          variant="outline"
          size="sm"
          disabled={!events.length && !items.length}
          onClick={() => setConfirmErase(true)}
        >
          Erase reports
        </Button>
      </div>
      <ConfirmDialog
        open={confirmErase}
        title="Erase agent run reports?"
        description="Generated agent reports will be permanently erased. Usage counts and run statuses will remain unchanged."
        confirmLabel="Erase reports"
        destructive
        busy={erasing}
        onCancel={() => setConfirmErase(false)}
        onConfirm={async () => {
          setErasing(true);
          try {
            await api(user, "records?table=history", "DELETE", {
              confirm: "delete execution content",
            });
            setEvents([]);
            setConfirmErase(false);
          } catch {
            setError("Cannot erase reports.");
            setConfirmErase(false);
          } finally {
            setErasing(false);
          }
        }}
      />
      <div style={{ display: "grid", gap: 6 }}>
        {items.map((item) => (
          <details
            key={item.id}
            style={{
              border: "1px solid var(--line)",
              borderRadius: "var(--r-md)",
              padding: "6px 12px",
              background: "var(--bg)",
            }}
          >
            <summary
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                flexWrap: "wrap",
              }}
            >
              <span className={statusPill(item.status)}>{item.status}</span>
              <span style={{ fontWeight: 500 }}>{item.kind}</span>
              <span className="muted" style={{ fontSize: 12 }}>
                {new Date(item.created_at).toLocaleString()}
              </span>
            </summary>
            {events
              .filter((event) => event.task_id === item.id)
              .sort((a, b) => a.step - b.step)
              .map((event) => (
                <div key={event.step} style={{ marginTop: 8 }}>
                  <strong style={{ fontSize: 12.5 }}>{event.label}</strong>
                  <pre>{event.result}</pre>
                </div>
              ))}
          </details>
        ))}
        {!items.length && (
          <p className="muted" style={{ fontSize: 13 }}>
            No runs on this page.
          </p>
        )}
      </div>
      <div style={{ marginTop: 10 }}>
        <Pages {...{ page, setPage, count: items.length }} />
      </div>
    </details>
  );
}

export function Pages({
  page,
  setPage,
  count,
}: {
  page: number;
  setPage: (page: number) => void;
  count: number;
}) {
  return page || count === 49 ? (
    <div style={{ display: "flex", gap: 8 }}>
      <Button
        variant="outline"
        size="sm"
        disabled={!page}
        onClick={() => setPage(page - 1)}
      >
        Previous
      </Button>
      <Button
        variant="outline"
        size="sm"
        disabled={count !== 49}
        onClick={() => setPage(page + 1)}
      >
        Next
      </Button>
    </div>
  ) : null;
}
