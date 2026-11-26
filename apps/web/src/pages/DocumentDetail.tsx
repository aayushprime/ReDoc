import { FIELD_SPECS, type DocumentDetailDto, type ValueDto } from "@redoc/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, ExternalLink, Minus, Plus, Upload } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { api } from "../api";
import { DocumentText } from "../components/DocumentText";
import { FieldRow } from "../components/FieldRow";
import { PdfViewer, type Zoom } from "../components/PdfViewer";
import { StatusBadge } from "../components/StatusBadge";
import { UploadDialog } from "../components/UploadDialog";
import { TYPE_LABELS, isActive } from "../format";
import { useReviewQueue } from "../lib/reviewQueue";

const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];

export function DocumentDetail() {
  const { id = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const requested = params.get("version") ? Number(params.get("version")) : undefined;
  const view: "pdf" | "text" = params.get("view") === "text" ? "text" : "pdf";
  const [chosenId, setChosenId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [zoom, setZoom] = useState<Zoom>("page");
  const [scaleNow, setScaleNow] = useState(1);
  const qc = useQueryClient();
  const queue = useReviewQueue(id);

  const setParam = useCallback(
    (key: string, value: string | null) =>
      setParams((p) => {
        const n = new URLSearchParams(p);
        if (value === null) n.delete(key);
        else n.set(key, value);
        return n;
      }),
    [setParams],
  );

  const { data, error, isLoading, refetch } = useQuery({
    queryKey: ["document", id, requested ?? null],
    queryFn: () => api.getDocument(id, requested),
    refetchInterval: (q) => (q.state.data && isActive(q.state.data.status) ? 2000 : false),
  });

  const retry = useMutation({
    mutationFn: () => api.retry(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["document", id] });
      qc.invalidateQueries({ queryKey: ["documents"] });
    },
  });

  // Stable order: the type's field order, so rows never jump while reviewing.
  const values = useMemo(() => {
    if (!data) return [];
    const order = new Map((FIELD_SPECS[data.type] ?? []).map((f, i) => [f.field, i]));
    return [...data.values].sort((a, b) => (order.get(a.field) ?? 99) - (order.get(b.field) ?? 99));
  }, [data]);
  const pending = values.filter((v) => v.reviewStatus === "pending");

  // The chosen row if it belongs to this version, else the first value that needs a human.
  const selected = values.find((v) => v.id === chosenId) ?? pending[0] ?? values[0] ?? null;
  const selectedId = selected?.id ?? null;
  const setSelectedId = useCallback((next: string) => {
    setChosenId(next);
    setEditingId(null);
  }, []);
  const readOnly = data?.view.readOnly ?? true;

  const advanceFrom = useCallback(
    (fromId: string) => {
      const i = values.findIndex((v) => v.id === fromId);
      const after = [...values.slice(i + 1), ...values.slice(0, i)].find((v) => v.reviewStatus === "pending" && v.id !== fromId);
      if (after) setSelectedId(after.id);
    },
    [values, setSelectedId],
  );

  const approveSelected = useMutation({
    mutationFn: (v: ValueDto) => api.review(v.id, { action: "approve" }),
    onSuccess: async (_r, v) => {
      await qc.invalidateQueries({ queryKey: ["document", id] });
      qc.invalidateQueries({ queryKey: ["documents"] });
      advanceFrom(v.id);
    },
  });

  const goDoc = useCallback((docId: string | undefined) => docId && navigate(`/documents/${docId}`), [navigate]);

  // Keyboard: j/k or arrows move, a approves, e corrects, n/p change document, t toggles the view.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.metaKey || e.ctrlKey || e.altKey || t.closest("input, textarea, select, [contenteditable]")) return;
      const i = values.findIndex((v) => v.id === selectedId);
      if ((e.key === "j" || e.key === "ArrowDown") && values.length) {
        e.preventDefault();
        setSelectedId(values[Math.min(i + 1, values.length - 1)]!.id);
      } else if ((e.key === "k" || e.key === "ArrowUp") && values.length) {
        e.preventDefault();
        setSelectedId(values[Math.max(i - 1, 0)]!.id);
      } else if (e.key === "a" && selected && !readOnly && selected.value !== null && selected.reviewStatus !== "approved") {
        approveSelected.mutate(selected);
      } else if (e.key === "e" && selected && !readOnly) {
        e.preventDefault();
        setEditingId(selected.id);
      } else if (e.key === "n") {
        goDoc(queue.next?.id);
      } else if (e.key === "p") {
        goDoc(queue.prev?.id);
      } else if (e.key === "t") {
        setParam("view", view === "pdf" ? "text" : null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [values, selectedId, selected, readOnly, approveSelected, goDoc, queue.next, queue.prev, view, setParam, setSelectedId]);

  if (isLoading) {
    return (
      <div className="review" aria-busy="true">
        <div className="review__head">
          <span className="skeleton" style={{ width: "18rem", height: "20px" }} />
        </div>
        <div className="split">
          <div className="pane pane--doc">
            <span className="skeleton" style={{ height: "70vh", margin: "16px" }} />
          </div>
          <div className="pane pane--fields">
            {[0, 1, 2, 3, 4].map((i) => (
              <span key={i} className="skeleton" style={{ height: "36px", margin: "12px 16px" }} />
            ))}
          </div>
        </div>
      </div>
    );
  }
  if (error || !data) {
    return (
      <div className="container page">
        <Link to="/" className="crumb">
          Documents
        </Link>
        <div className="notice notice--error" role="alert">
          <span>Could not load this document: {error?.message ?? "not found"}</span>
          <button type="button" className="btn" onClick={() => refetch()}>
            Try again
          </button>
        </div>
      </div>
    );
  }

  const latest = data.currentVersion;
  const quote = selected && selected.value !== null ? selected.evidence : null;
  const highlight = selected && selected.evidenceStart !== null ? { start: selected.evidenceStart, end: selected.evidenceEnd! } : null;
  const stepZoom = (dir: 1 | -1) => {
    const next = dir > 0 ? ZOOMS.find((z) => z > scaleNow + 0.01) : [...ZOOMS].reverse().find((z) => z < scaleNow - 0.01);
    if (next) setZoom(next);
  };
  const docComplete = !readOnly && values.length > 0 && pending.length === 0;

  return (
    <div className="review">
      <header className="review__head">
        <div className="review__title">
          <Link to="/" className="icon-btn back-btn" aria-label="Back to documents" title="Back to documents">
            <ChevronLeft size={18} aria-hidden="true" />
          </Link>
          <span className="tag tag--plain">{TYPE_LABELS[data.type]}</span>
          <h1>{data.title}</h1>
          <StatusBadge status={latest.extraction.status} error={latest.extraction.lastError} />
        </div>
        <div className="review__actions">
          {latest.extraction.status === "failed" && (
            <button type="button" className="btn btn--danger btn--sm" onClick={() => retry.mutate()} disabled={retry.isPending} aria-busy={retry.isPending}>
              {retry.isPending ? "Retrying" : "Retry extraction"}
            </button>
          )}
          <a href={api.fileUrl(id, data.view.versionNo)} target="_blank" rel="noreferrer" className="btn btn--quiet btn--sm">
            <ExternalLink size={14} aria-hidden="true" /> Open PDF
          </a>
          <button type="button" className="btn btn--sm" onClick={() => setUploading(true)}>
            <Upload size={14} aria-hidden="true" /> New version
          </button>
        </div>
      </header>

      <div className="split">
        <section className="pane pane--doc" aria-label={view === "pdf" ? "PDF" : "Extracted text"}>
          {view === "pdf" && (
            <div className="viewer-tools" role="toolbar" aria-label="Zoom">
              <button type="button" className="icon-btn" aria-label="Zoom out" onClick={() => stepZoom(-1)} disabled={scaleNow <= ZOOMS[0]! + 0.01}>
                <Minus size={15} aria-hidden="true" />
              </button>
              <span className="zoom-value num" aria-live="polite">
                {Math.round(scaleNow * 100)}%
              </span>
              <button type="button" className="icon-btn" aria-label="Zoom in" onClick={() => stepZoom(1)} disabled={scaleNow >= ZOOMS[ZOOMS.length - 1]! - 0.01}>
                <Plus size={15} aria-hidden="true" />
              </button>
              <span className="viewer-tools__sep" aria-hidden="true" />
              <div className="segmented segmented--tools" role="group" aria-label="Fit">
                <button type="button" aria-pressed={zoom === "width"} onClick={() => setZoom("width")} title="Fit the page width">
                  Width
                </button>
                <button type="button" aria-pressed={zoom === "page"} onClick={() => setZoom("page")} title="Fit the whole page">
                  Page
                </button>
              </div>
            </div>
          )}
          <div className="pane__scroll">
            {view === "pdf" ? (
              <PdfViewer key={api.fileUrl(id, data.view.versionNo)} url={api.fileUrl(id, data.view.versionNo)} zoom={zoom} quote={quote} onScale={setScaleNow} />
            ) : data.view.text ? (
              <div className="textview">
                <DocumentText text={data.view.text} highlight={highlight} />
              </div>
            ) : (
              <p className="viewer__msg">Text not parsed yet.</p>
            )}
          </div>
        </section>

        <section className="pane pane--fields" aria-label="Extracted values">
          <div className="fields-head">
            <h2>Fields</h2>
            <div className="fields-head__counts">
              {pending.length > 0 ? <span className="tag tag--todo">{pending.length} to review</span> : values.length > 0 && <span className="tag tag--ok">All reviewed</span>}
              {data.view.progress.carriedOver > 0 && <span className="tag tag--carried">{data.view.progress.carriedOver} carried</span>}
            </div>
          </div>
          <div className="fields-body">
          <Notices data={data} onShowCurrent={() => setParam("version", null)} />
          {values.length === 0 ? (
            <div className="empty">
              <h2>{isActive(data.view.extraction.status) ? "Extracting" : "No values"}</h2>
              <p>{isActive(data.view.extraction.status) ? "Values appear here as soon as the model has read this version." : "This version has no extracted values."}</p>
            </div>
          ) : (
            <ul className="fields" aria-label="Fields">
              {values.map((v) => (
                <FieldRow
                  key={v.id}
                  value={v}
                  documentId={id}
                  readOnly={readOnly}
                  selected={v.id === selectedId}
                  correcting={v.id === editingId}
                  onCorrect={(open) => {
                    if (open) setChosenId(v.id);
                    setEditingId(open ? v.id : null);
                  }}
                  onSelect={() => setSelectedId(v.id)}
                  onReviewed={() => advanceFrom(v.id)}
                />
              ))}
            </ul>
          )}
          {docComplete && (
            <div className="done-strip" role="status">
              <span>All values in this document are reviewed.</span>
              {queue.next ? (
                <button type="button" className="btn btn--primary btn--sm" onClick={() => goDoc(queue.next!.id)}>
                  Next document
                </button>
              ) : (
                <Link to="/" className="btn btn--sm">
                  Back to documents
                </Link>
              )}
            </div>
          )}
          <p className="shortcuts">
            <kbd>j</kbd>
            <kbd>k</kbd> move <kbd>a</kbd> approve <kbd>e</kbd> correct <kbd>n</kbd>
            <kbd>p</kbd> document <kbd>t</kbd> PDF or text
          </p>
          </div>
        </section>
      </div>

      <nav className="dock" aria-label="Review controls">
        <div className="segmented segmented--dock" role="tablist" aria-label="Document view">
          <button type="button" role="tab" aria-selected={view === "pdf"} onClick={() => setParam("view", null)}>
            PDF
          </button>
          <button type="button" role="tab" aria-selected={view === "text"} onClick={() => setParam("view", "text")}>
            Text
          </button>
        </div>
        <span className="dock__sep" aria-hidden="true" />
        <button type="button" className="dock__btn" onClick={() => goDoc(queue.prev?.id)} disabled={!queue.prev} title={queue.prev ? `Previous: ${queue.prev.title}` : "No other document to review"}>
          <ChevronLeft size={16} aria-hidden="true" /> Previous
        </button>
        <span className="dock__count" title="Documents with values to review">
          <span className="num">{queue.remainingDocs}</span> to go
        </span>
        <button type="button" className="dock__btn" onClick={() => goDoc(queue.next?.id)} disabled={!queue.next} title={queue.next ? `Next: ${queue.next.title}` : "No other document to review"}>
          Next <ChevronRight size={16} aria-hidden="true" />
        </button>
        <span className="dock__sep" aria-hidden="true" />
        <label className="dock__version">
          <span className="visually-hidden">Version</span>
          <select
            className="mini-select mini-select--dock"
            value={data.view.versionNo}
            onChange={(e) => {
              const n = Number(e.target.value);
              setParam("version", n === data.reviewVersionNo ? null : String(n));
            }}
          >
            {[...data.versions].reverse().map((v) => (
              <option key={v.id} value={v.versionNo}>
                Version {v.versionNo}
                {v.versionNo === data.reviewVersionNo ? " (current)" : ""}
                {v.extraction.status !== "extracted" ? `, ${v.extraction.status}` : ""}
              </option>
            ))}
          </select>
        </label>
      </nav>

      {uploading && (
        <UploadDialog mode="version" documentId={id} documentTitle={data.title} nextVersion={data.currentVersionNo + 1} onClose={() => setUploading(false)} />
      )}
    </div>
  );
}

function Notices({ data, onShowCurrent }: { data: DocumentDetailDto; onShowCurrent: () => void }) {
  const latest = data.currentVersion;
  const out: React.ReactNode[] = [];
  if (isActive(latest.extraction.status)) {
    out.push(
      <p key="active" className="notice notice--live notice--sm" role="status">
        Version {latest.versionNo} is {latest.extraction.status === "queued" ? "queued" : "being extracted"}
        {data.reviewVersionNo !== null && data.reviewVersionNo !== latest.versionNo ? `; reviews on version ${data.reviewVersionNo} carry over.` : "."}
      </p>,
    );
  }
  if (data.view.readOnly && data.view.versionNo !== latest.versionNo) {
    const superseded = data.view.extraction.status === "superseded";
    out.push(
      <p key="history" className="notice notice--sm">
        <span>
          Version {data.view.versionNo} is read-only history{superseded ? `, superseded by version ${data.view.extraction.supersededByVersionNo}` : ""}.
        </span>
        {data.reviewVersionNo !== null && (
          <button type="button" className="linkish" onClick={onShowCurrent}>
            Current version
          </button>
        )}
      </p>,
    );
  }
  if (!data.view.readOnly && data.view.extraction.baselineVersionNo) {
    const changed = data.values.filter((v) => v.carryStatus === "changed").length;
    out.push(
      <p key="carry" className="notice notice--sm">
        Against version {data.view.extraction.baselineVersionNo}: {changed} changed, {data.view.progress.carriedOver} carried over.
      </p>,
    );
  }
  return out.length ? <div className="notices">{out}</div> : null;
}
