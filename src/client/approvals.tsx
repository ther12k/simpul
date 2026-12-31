import { Check, Clock, X } from "lucide-react";
import { useState } from "react";

export type Approval = {
  id: string; action: string; args: Record<string, unknown>; requestedBy: string; requestedByName?: string | null;
  createdAt: number; expiresAt: number; status: string;
};
const labels: Record<string, string> = {
  "channel.delete": "Delete channel",
  "task.delete": "Delete task",
  "doc.delete": "Delete document",
  "message.delete": "Delete message",
  "group.delete": "Delete sidebar category",
  "channel.member_remove": "Remove member",
  "channel.member_role": "Change member role",
  "channel.create": "Create channel",
  "task.create": "Create task",
};
const statusLabel: Record<string, string> = { consumed: "Approved", pending: "Pending", rejected: "Rejected", failed: "Failed", expired: "Expired" };
const filters = [["pending", "Pending"], ["consumed", "Approved"], ["rejected", "Rejected"], ["all", "All requests"]] as const;
const when = (date: number) => new Date(date).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
const title = (a: Approval) => labels[a.action] ?? a.action;
const status = (a: Approval) => <span className={`approval-status ${a.status}`}>{statusLabel[a.status] ?? a.status}</span>;

export function ApprovalQueue({ approvals, nameOf, decide }: {
  approvals: Approval[];
  nameOf: (id: string) => string;
  decide: (id: string, approved: boolean) => Promise<void>;
}) {
  const [filter, selectFilter] = useState<(typeof filters)[number][0]>("pending");
  const [selected, select] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const queue = approvals.filter((a) => filter === "all" || a.status === filter).sort((a, b) =>
    a.status === "pending" && b.status === "pending" ? a.expiresAt - b.expiresAt
      : a.status === "pending" ? -1 : b.status === "pending" ? 1 : b.createdAt - a.createdAt);
  const request = queue.find((a) => a.id === selected) ?? queue[0];
  const requester = (a: Approval) => a.requestedByName ?? nameOf(a.requestedBy);
  const counts = [
    { status: "pending", label: "Pending review", Icon: Clock },
    { status: "consumed", label: "Approved", Icon: Check },
    { status: "rejected", label: "Rejected", Icon: X },
  ];
  const review = async (approved: boolean) => {
    if (!request || busy) return;
    setBusy(true);
    setError("");
    try { await decide(request.id, approved); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  return <section className="panel approval-queue" aria-label="Approval queue">
    <header className="approval-heading"><h2>Approvals</h2></header>
    <dl className="approval-summary">
      {counts.map(({ status, label, Icon }) => <div key={status}>
        <dt>{label}</dt><dd>{approvals.filter((a) => a.status === status).length}</dd>
        <Icon className={`approval-status ${status}`} size={32} aria-hidden="true" />
      </div>)}
    </dl>
    <nav className="approval-filters" aria-label="Approval status">
      {filters.map(([id, label]) => <button key={id} aria-pressed={filter === id} onClick={() => {
        selectFilter(id); select(null); setError("");
      }}>{label}</button>)}
    </nav>
    {error && <p role="alert" className="notice">{error}</p>}
    <div className="approval-grid">
      <section className="approval-list" aria-label="Requests">
        <h3>{queue.length} {queue.length === 1 ? "request" : "requests"}</h3>
        {queue.map((a) => <button key={a.id} className="approval-row" aria-pressed={a.id === request?.id}
          onClick={() => { select(a.id); setError(""); }}>
          <strong>{title(a)}</strong>{status(a)}
          <span>{requester(a)}</span>
          <span>{a.status === "pending" ? when(a.expiresAt) : when(a.createdAt)}</span>
        </button>)}
        {queue.length === 0 && <p className="topic">No {filter === "pending" ? "pending " : ""}requests.</p>}
      </section>
      {request && <section className="approval-detail" aria-label="Request details">
        <header>
          <div><span className="eyebrow">Approval request</span><h3>{title(request)}</h3></div>
          {status(request)}
          <p className="topic">Requested by {requester(request)} · {when(request.createdAt)}</p>
        </header>
        <div className="approval-args">
          <h4>Exact arguments</h4>
          <pre>{JSON.stringify(request.args, null, 2)}</pre>
        </div>
        {request.status === "pending" && <footer>
          <span className="topic">Expires {when(request.expiresAt)}</span>
          <div className="actions">
            <button disabled={busy} onClick={() => void review(false)}>Reject</button>
            <button disabled={busy} className="primary" onClick={() => void review(true)}>Approve once</button>
          </div>
        </footer>}
      </section>}
    </div>
  </section>;
}
