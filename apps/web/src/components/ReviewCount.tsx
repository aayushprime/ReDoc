import type { ProgressDto } from "@redoc/contracts";

/** "6 of 8 reviewed": tangerine while values are left, green once everything is reviewed. */
export function ReviewCount({ progress }: { progress: ProgressDto }) {
  const { total, pending } = progress;
  if (total === 0) return <span className="meta">No values</span>;
  const done = total - pending;
  return (
    <span className={pending > 0 ? "tag tag--todo" : "tag tag--ok"} title={pending > 0 ? `${pending} left to review` : "Everything reviewed"}>
      <span className="num">{done}</span>&nbsp;of&nbsp;<span className="num">{total}</span>&nbsp;reviewed
    </span>
  );
}
