import { LIST_VIEWS, type DocumentSort, type ListDocumentsQuery, type ListView } from "@redoc/contracts";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Search, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { api } from "../api";
import { DateRangePicker } from "../components/DateRangePicker";
import { ReviewCount } from "../components/ReviewCount";
import { StatusBadge } from "../components/StatusBadge";
import { UploadDialog } from "../components/UploadDialog";
import { TYPE_LABELS, isActive, relativeTime } from "../format";
import { useReviewQueue } from "../lib/reviewQueue";

const PAGE_SIZES = [25, 50, 100];
const FILTER_KEYS = ["q", "from", "to"] as const;
const VIEW_LABELS: Record<ListView, string> = { all: "All", to_review: "To review", reviewed: "Reviewed", issues: "Issues" };
type Update = (patch: Record<string, string | null>) => void;

/** Read the list query from the URL (the URL is the source of truth for filters, sort and page). */
function useListQuery() {
  const [params, setParams] = useSearchParams();
  const query: Partial<ListDocumentsQuery> = {
    q: params.get("q") ?? undefined,
    view: (params.get("view") as ListView) ?? "all",
    from: params.get("from") ?? undefined,
    to: params.get("to") ?? undefined,
    sort: (params.get("sort") as DocumentSort) ?? "created",
    dir: (params.get("dir") as "asc" | "desc") ?? "desc",
    page: Number(params.get("page") ?? 1) || 1,
    pageSize: Number(params.get("pageSize") ?? 25) || 25,
  };
  /** Set some params; anything other than page/pageSize also resets to page 1. */
  const update: Update = (patch) =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        for (const [k, v] of Object.entries(patch)) {
          if (v === null || v === "") n.delete(k);
          else n.set(k, v);
        }
        if (!("page" in patch)) n.delete("page");
        return n;
      },
      { replace: true },
    );
  const filtered = FILTER_KEYS.some((k) => params.get(k));
  return { query, update, filtered };
}

export function DocumentList() {
  const [uploading, setUploading] = useState(false);
  const navigate = useNavigate();
  const queue = useReviewQueue();
  const { query, update, filtered } = useListQuery();

  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: ["documents", "list", query],
    queryFn: () => api.listDocuments(query),
    placeholderData: keepPreviousData,
    // Poll only while something on this page is in flight.
    refetchInterval: (q) => (q.state.data?.documents.some((d) => isActive(d.status)) ? 2000 : false),
  });

  const outOfRange = !!data && data.total > 0 && (query.page ?? 1) > data.pageCount;
  const lastPage = data?.pageCount;
  // A filter change can leave us past the last page: step back to it.
  useEffect(() => {
    if (outOfRange && lastPage) update({ page: String(lastPage) });
    // update is recreated every render; this only reacts to the range check
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outOfRange, lastPage]);

  const sortBy = (key: DocumentSort) => {
    const dir = query.sort === key ? (query.dir === "desc" ? "asc" : "desc") : key === "title" ? "asc" : "desc";
    const isDefault = key === "created" && dir === "desc";
    update({ sort: isDefault ? null : key, dir: isDefault ? null : dir });
  };

  return (
    <div className="container page page--list">
      <div className="page-head">
        <div>
          <h1>Documents</h1>
          {queue.loaded && (
            <p className="sub">
              {queue.remainingValues > 0 ? (
                <>
                  <strong className="num">{queue.remainingValues}</strong> value{queue.remainingValues === 1 ? "" : "s"} to review
                  {queue.remainingDocs > 1 ? ` in ${queue.remainingDocs} documents` : ""}.
                </>
              ) : (
                "Nothing waiting for review."
              )}
            </p>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={queue.first ? "btn" : "btn btn--primary"} onClick={() => setUploading(true)}>
            Upload documents
          </button>
          {queue.first && (
            <button type="button" className="btn btn--primary" onClick={() => navigate(`/documents/${queue.first!.id}`)}>
              Continue reviewing
            </button>
          )}
        </div>
      </div>

      <div className="list-tools">
        <div className="tabs" role="tablist" aria-label="Documents">
          {LIST_VIEWS.map((v) => (
            <button key={v} type="button" role="tab" aria-selected={query.view === v} className="tabs__tab" onClick={() => update({ view: v === "all" ? null : v })}>
              {VIEW_LABELS[v]}
              {data && <span className="tabs__count num">{data.counts[v]}</span>}
            </button>
          ))}
        </div>
        <FilterBar query={query} update={update} filtered={filtered} />
      </div>

      {error ? (
        <div className="notice notice--error" role="alert">
          <span>Could not load documents: {error.message}</span>
          <button type="button" className="btn" onClick={() => refetch()}>
            Try again
          </button>
        </div>
      ) : (
        <div className="table-wrap" aria-busy={isFetching}>
          <div className="table-scroll">
          <table className="table table--fixed">
            <colgroup>
              <col />
              <col className="col-type" />
              <col className="col-version" />
              <col className="col-status" />
              <col className="col-review" />
              <col className="col-date" />
            </colgroup>
            <thead>
              <tr>
                <SortTh label="Document" sortKey="title" query={query} onSort={sortBy} />
                <th scope="col">Type</th>
                <th scope="col">Version</th>
                <th scope="col">Extraction</th>
                <SortTh label="Review" sortKey="pending" query={query} onSort={sortBy} />
                <SortTh label="Uploaded" sortKey="created" query={query} onSort={sortBy} align="right" />
              </tr>
            </thead>
            <tbody>
              {isLoading &&
                Array.from({ length: 8 }, (_, i) => (
                  <tr key={i} aria-hidden="true">
                    <td data-col="doc">
                      <span className="skeleton" style={{ width: "18rem" }} />
                    </td>
                    <td data-col="type">
                      <span className="skeleton" style={{ width: "4rem" }} />
                    </td>
                    <td>
                      <span className="skeleton" style={{ width: "2rem" }} />
                    </td>
                    <td>
                      <span className="skeleton" style={{ width: "5rem" }} />
                    </td>
                    <td data-col="review">
                      <span className="skeleton" style={{ width: "6rem" }} />
                    </td>
                    <td data-col="updated" />
                  </tr>
                ))}
              {data?.documents.map((d) => (
                <tr key={d.id}>
                  <td data-col="doc" title={d.title}>
                    <Link to={`/documents/${d.id}`} className="doc-link">
                      {d.title}
                    </Link>
                  </td>
                  <td data-col="type" title={TYPE_LABELS[d.type]}>
                    <span className="meta">{TYPE_LABELS[d.type]}</span>
                  </td>
                  <td title={d.reviewVersionNo !== null && d.reviewVersionNo !== d.currentVersionNo ? `Version ${d.currentVersionNo} is in progress; reviewing version ${d.reviewVersionNo}` : `Version ${d.currentVersionNo}`}>
                    <span className="num">v{d.currentVersionNo}</span>
                    {d.reviewVersionNo !== null && d.reviewVersionNo !== d.currentVersionNo && <span className="meta"> (v{d.reviewVersionNo} open)</span>}
                  </td>
                  <td data-col="status">
                    <StatusBadge status={d.status} error={d.lastError} />
                  </td>
                  <td data-col="review">{d.progress ? <ReviewCount progress={d.progress} /> : null}</td>
                  <td data-col="updated" className="text-right" title={new Date(d.createdAt).toLocaleString()}>
                    <span className="meta">{relativeTime(d.createdAt)}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {data && data.total === 0 && (
            <div className="empty">
              {filtered ? (
                <>
                  <h2>No documents match</h2>
                  <p>Try a different name or a wider upload date range.</p>
                  <button type="button" className="btn" onClick={() => update(Object.fromEntries(FILTER_KEYS.map((k) => [k, null])))}>
                    Clear filters
                  </button>
                </>
              ) : (
                <>
                  <h2>No documents yet</h2>
                  <p>Upload PDFs and their values appear here for review.</p>
                  <button type="button" className="btn" onClick={() => setUploading(true)}>
                    Upload documents
                  </button>
                </>
              )}
            </div>
          )}

          </div>

          {data && data.total > 0 && <Pager page={data.page} pageCount={data.pageCount} pageSize={data.pageSize} total={data.total} update={update} />}
        </div>
      )}
      {uploading && <UploadDialog mode="new" onClose={() => setUploading(false)} />}
    </div>
  );
}

function SortTh({
  label,
  sortKey,
  query,
  onSort,
  align,
}: {
  label: string;
  sortKey: DocumentSort;
  query: Partial<ListDocumentsQuery>;
  onSort: (k: DocumentSort) => void;
  align?: "right";
}) {
  const active = query.sort === sortKey;
  const Icon = query.dir === "asc" ? ArrowUp : ArrowDown;
  return (
    <th scope="col" aria-sort={active ? (query.dir === "asc" ? "ascending" : "descending") : "none"} className={align === "right" ? "text-right" : undefined}>
      <button type="button" className="th-sort" data-active={active} onClick={() => onSort(sortKey)}>
        {label}
        {active && <Icon size={12} aria-hidden="true" />}
      </button>
    </th>
  );
}

function FilterBar({ query, update, filtered }: { query: Partial<ListDocumentsQuery>; update: Update; filtered: boolean }) {
  const committed = query.q ?? "";
  const [text, setText] = useState(committed);
  // Follow the URL when it changes from elsewhere (Clear filters, back/forward).
  const [seen, setSeen] = useState(committed);
  if (committed !== seen) {
    setSeen(committed);
    if (committed !== text.trim()) setText(committed);
  }
  // Debounce the name search into the URL.
  useEffect(() => {
    if (committed === text.trim()) return;
    const t = setTimeout(() => update({ q: text.trim() || null }), 300);
    return () => clearTimeout(t);
    // update is recreated every render; the debounce only reacts to the text
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, committed]);

  return (
    <div className="filterbar" role="search" aria-label="Filter documents">
      <label className="search">
        <Search size={15} aria-hidden="true" />
        <span className="visually-hidden">Name</span>
        <input type="search" name="q" autoComplete="off" placeholder="Search by name" value={text} onChange={(e) => setText(e.target.value)} />
      </label>
      <div className="filterbar__right">
        <DateRangePicker label="Uploaded" from={query.from} to={query.to} onChange={(from, to) => update({ from, to })} />
        {filtered && (
          <button type="button" className="btn btn--quiet btn--sm" onClick={() => update(Object.fromEntries(FILTER_KEYS.map((k) => [k, null])))}>
            <X size={14} aria-hidden="true" /> Clear all
          </button>
        )}
      </div>
    </div>
  );
}

function Pager({ page, pageCount, pageSize, total, update }: { page: number; pageCount: number; pageSize: number; total: number; update: Update }) {
  const go = (p: number) => update({ page: p <= 1 ? null : String(p) });
  const from = (page - 1) * pageSize + 1;
  const to = Math.min(page * pageSize, total);
  return (
    <nav className="pager" aria-label="Pagination">
      <span className="pager__range">
        <span className="num">
          {from} to {to}
        </span>{" "}
        of <span className="num">{total}</span>
      </span>
      <div className="pager__nav">
        <button type="button" className="icon-btn" aria-label="First page" disabled={page <= 1} onClick={() => go(1)}>
          <ChevronsLeft size={16} aria-hidden="true" />
        </button>
        <button type="button" className="icon-btn" aria-label="Previous page" disabled={page <= 1} onClick={() => go(page - 1)}>
          <ChevronLeft size={16} aria-hidden="true" />
        </button>
        <span className="pager__page">
          Page <span className="num">{page}</span> of <span className="num">{pageCount}</span>
        </span>
        <button type="button" className="icon-btn" aria-label="Next page" disabled={page >= pageCount} onClick={() => go(page + 1)}>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
        <button type="button" className="icon-btn" aria-label="Last page" disabled={page >= pageCount} onClick={() => go(pageCount)}>
          <ChevronsRight size={16} aria-hidden="true" />
        </button>
      </div>
      <label className="pager__size">
        <span>Rows</span>
        <select className="mini-select" value={pageSize} onChange={(e) => update({ pageSize: e.target.value === "25" ? null : e.target.value, page: null })}>
          {PAGE_SIZES.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </label>
    </nav>
  );
}
