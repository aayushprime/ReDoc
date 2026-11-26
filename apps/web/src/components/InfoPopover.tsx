import { Info } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

/** A small (i) button that toggles a popover with details. Closes on Escape or an outside click. */
export function InfoPopover({ label, children }: { label: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const [up, setUp] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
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

  return (
    <span className="info" ref={ref}>
      <button
        type="button"
        className="icon-btn icon-btn--xs"
        aria-label={label}
        aria-expanded={open}
        aria-controls={id}
        onClick={(e) => {
          e.stopPropagation();
          // Open upwards when there is no room below (e.g. the last rows of a scrolling table).
          const r = e.currentTarget.getBoundingClientRect();
          setUp(window.innerHeight - r.bottom < 200);
          setOpen((o) => !o);
        }}
      >
        <Info size={14} aria-hidden="true" />
      </button>
      {open && (
        <span id={id} role="dialog" aria-label={label} className={up ? "popover popover--up" : "popover"}>
          {children}
        </span>
      )}
    </span>
  );
}
