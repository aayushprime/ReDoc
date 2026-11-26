import { useEffect, useId, useRef, useState } from "react";
import { REVIEWER_KEY } from "../api";

function load(): string {
  try {
    return localStorage.getItem(REVIEWER_KEY) ?? "";
  } catch {
    return "";
  }
}

/**
 * Reviewer identity as a profile button: the initial when a name is set, "?" when not.
 * The name is kept in this browser and sent with each review as x-reviewer (real auth is out of scope).
 */
export function ReviewerName() {
  const [name, setName] = useState(load);
  const [draft, setDraft] = useState(name);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const save = () => {
    const v = draft.trim();
    try {
      localStorage.setItem(REVIEWER_KEY, v);
    } catch {
      /* private mode: the name lasts for this tab only */
    }
    setName(v);
    setOpen(false);
  };

  const initial = name ? name.trim()[0]!.toUpperCase() : "?";

  return (
    <div className="profile" ref={ref}>
      <button
        type="button"
        className="avatar"
        data-empty={!name}
        aria-label={name ? `Reviewer: ${name}. Change name` : "Set your reviewer name"}
        aria-expanded={open}
        aria-controls={id}
        title={name || "Set your reviewer name"}
        onClick={() => {
          setDraft(name);
          setOpen((o) => !o);
        }}
      >
        {initial}
      </button>
      {open && (
        <form
          id={id}
          className="popover popover--right"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <label className="field field--compact">
            <span className="field__label">Reviewer name</span>
            <input autoFocus name="reviewer" autoComplete="name" className="field__control" value={draft} placeholder="Your name" onChange={(e) => setDraft(e.target.value)} />
          </label>
          <span className="popover__hint">Saved in this browser and attached to every review you make.</span>
          <div className="flex justify-end gap-2">
            <button type="button" className="btn btn--quiet btn--sm" onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button type="submit" className="btn btn--primary btn--sm">
              Save
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
