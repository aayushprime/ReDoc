import { DOCUMENT_TYPES, type DocumentType } from "@redoc/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { api } from "../api";
import { TYPE_LABELS } from "../format";

const MAX_BYTES = 20 * 1024 * 1024;
const MAX_FILES = 20;
const CONCURRENCY = 4;

type ItemState = "ready" | "uploading" | "done" | "error";
interface Item {
  key: string;
  file: File;
  /** null = use the default type */
  type: DocumentType | null;
  state: ItemState;
  error?: string;
  documentId?: string;
}

type Props =
  | { mode: "new"; onClose: () => void }
  | { mode: "version"; documentId: string; documentTitle: string; nextVersion: number; onClose: () => void };

function validate(f: File): string | undefined {
  if (f.type && f.type !== "application/pdf" && !/\.pdf$/i.test(f.name)) return "Not a PDF";
  if (f.size > MAX_BYTES) return "Larger than 20 MB";
  return undefined;
}

/** Run `fn` over items with at most `n` in flight. Each item succeeds or fails on its own. */
async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(n, queue.length) }, async () => {
      for (let t = queue.shift(); t !== undefined; t = queue.shift()) await fn(t);
    }),
  );
}

export function UploadDialog(props: Props) {
  const multi = props.mode === "new";
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [items, setItems] = useState<Item[]>([]);
  const [defaultType, setDefaultType] = useState<DocumentType>("invoice");
  const [dragging, setDragging] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dropRef = useRef<HTMLDivElement>(null);
  const { onClose } = props;

  useEffect(() => {
    dropRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const patch = (key: string, p: Partial<Item>) => setItems((cur) => cur.map((i) => (i.key === key ? { ...i, ...p } : i)));

  const add = (files: FileList | File[] | null | undefined) => {
    if (!files) return;
    setNotice(null);
    const incoming = [...files];
    setItems((cur) => {
      const room = multi ? MAX_FILES - cur.length : 1;
      if (incoming.length > room) setNotice(multi ? `Up to ${MAX_FILES} files at a time; ${incoming.length - Math.max(room, 0)} left out.` : "One file per version.");
      const next = incoming.slice(0, Math.max(room, 0)).map((file): Item => {
        const error = validate(file);
        return { key: `${file.name}-${file.size}-${file.lastModified}-${Math.random()}`, file, type: null, state: error ? "error" : "ready", error };
      });
      return multi ? [...cur, ...next] : next;
    });
  };

  const upload = useMutation({
    mutationFn: async () => {
      const todo = items.filter((i) => i.state === "ready" || (i.state === "error" && !validate(i.file)));
      await pool(todo, CONCURRENCY, async (item) => {
        patch(item.key, { state: "uploading", error: undefined });
        try {
          const doc =
            props.mode === "new"
              ? await api.upload(item.file, item.type ?? defaultType)
              : await api.uploadVersion(props.documentId, item.file);
          patch(item.key, { state: "done", documentId: doc.id });
        } catch (err) {
          patch(item.key, { state: "error", error: (err as Error).message });
        }
      });
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ["documents"] });
      if (props.mode === "version") qc.invalidateQueries({ queryKey: ["document", props.documentId] });
    },
  });

  // Close once everything is in (the list shows each document's own progress from here).
  const allDone = items.length > 0 && items.every((i) => i.state === "done");
  useEffect(() => {
    if (!allDone || upload.isPending) return;
    const only = items.length === 1 ? items[0] : undefined;
    onClose();
    if (props.mode === "new" && only?.documentId) navigate(`/documents/${only.documentId}`);
  }, [allDone, upload.isPending, items, onClose, navigate, props.mode]);

  const sendable = items.filter((i) => i.state === "ready" || (i.state === "error" && !validate(i.file))).length;
  const failed = items.filter((i) => i.state === "error").length;

  return (
    <div className="scrim" onMouseDown={props.onClose}>
      <div role="dialog" aria-modal="true" aria-labelledby="upload-title" className="dialog dialog--wide" onMouseDown={(e) => e.stopPropagation()}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            upload.mutate();
          }}
        >
          <div className="dialog__head">
            <h2 id="upload-title">{multi ? "Upload documents" : `Upload version ${props.nextVersion}`}</h2>
            <p>
              {multi
                ? `Up to ${MAX_FILES} PDFs. Each one is extracted on its own.`
                : `${props.documentTitle}. Reviews whose evidence is unchanged carry over.`}
            </p>
          </div>

          <div className="dialog__body">
            <div
              ref={dropRef}
              role="button"
              tabIndex={0}
              aria-label={multi ? "Choose PDFs" : "Choose a PDF"}
              data-dragging={dragging}
              className="dropzone"
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                add(e.dataTransfer.files);
              }}
              onClick={() => inputRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  inputRef.current?.click();
                }
              }}
            >
              <input
                ref={inputRef}
                type="file"
                name="files"
                accept="application/pdf,.pdf"
                multiple={multi}
                hidden
                onChange={(e) => {
                  add(e.target.files);
                  e.target.value = "";
                }}
              />
              <strong>{multi ? "Drop PDFs here, or click to choose" : "Drop a PDF here, or click to choose one"}</strong>
              <span>Text-based PDFs up to 20 MB each</span>
            </div>

            {multi && (
              <label className="field">
                <span className="field__label">Type for all files</span>
                <select name="defaultType" className="field__control" value={defaultType} onChange={(e) => setDefaultType(e.target.value as DocumentType)}>
                  {DOCUMENT_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {TYPE_LABELS[t]}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {items.length > 0 && (
              <ul className="filelist" aria-label="Files">
                {items.map((i) => (
                  <li key={i.key} className="filelist__row" data-state={i.state}>
                    <span className="filelist__name" title={i.file.name}>
                      {i.file.name}
                    </span>
                    <span className="filelist__size num">{(i.file.size / 1024).toFixed(0)} KB</span>
                    {multi && (
                      <select
                        aria-label={`Type for ${i.file.name}`}
                        className="mini-select"
                        value={i.type ?? ""}
                        disabled={i.state === "uploading" || i.state === "done"}
                        onChange={(e) => patch(i.key, { type: (e.target.value || null) as DocumentType | null })}
                      >
                        <option value="">{TYPE_LABELS[defaultType]} (default)</option>
                        {DOCUMENT_TYPES.map((t) => (
                          <option key={t} value={t}>
                            {TYPE_LABELS[t]}
                          </option>
                        ))}
                      </select>
                    )}
                    <span className="filelist__state">
                      {i.state === "uploading" && <span className="chip chip--live">Uploading</span>}
                      {i.state === "done" && (
                        <span className="chip chip--ok">
                          <Check size={12} aria-hidden="true" /> Uploaded
                        </span>
                      )}
                      {i.state === "error" && (
                        <span className="chip chip--error" title={i.error}>
                          {i.error}
                        </span>
                      )}
                    </span>
                    <button
                      type="button"
                      className="icon-btn icon-btn--xs"
                      aria-label={`Remove ${i.file.name}`}
                      disabled={i.state === "uploading" || i.state === "done"}
                      onClick={() => setItems((cur) => cur.filter((x) => x.key !== i.key))}
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            )}

            {notice && <p className="notice">{notice}</p>}
          </div>

          <div className="dialog__foot">
            <span className="dialog__count">
              {items.length > 0 && (
                <>
                  <span className="num">{items.length}</span> of {multi ? MAX_FILES : 1}
                  {failed > 0 && `, ${failed} need attention`}
                </>
              )}
            </span>
            <button type="button" className="btn btn--quiet" onClick={props.onClose}>
              {items.some((i) => i.state === "done") ? "Close" : "Cancel"}
            </button>
            <button type="submit" className="btn btn--primary" disabled={sendable === 0 || upload.isPending} aria-busy={upload.isPending}>
              {upload.isPending ? "Uploading" : failed > 0 && sendable > 0 && items.some((i) => i.state === "done") ? "Retry failed" : `Upload${sendable > 1 ? ` ${sendable}` : ""}`}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
