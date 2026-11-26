import { CalendarDays, ChevronLeft, ChevronRight, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { DayPicker, type DateRange } from "react-day-picker";

/** YYYY-MM-DD in local time (the API filters whole days). */
const toIso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const fromIso = (s?: string) => {
  if (!s) return undefined;
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y!, m! - 1, d!);
};
const fmt = (d: Date, withYear: boolean) => d.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(withYear ? { year: "numeric" } : {}) });

export function rangeLabel(from?: string, to?: string): string {
  const f = fromIso(from);
  const t = fromIso(to);
  if (!f && !t) return "Any time";
  if (f && t && toIso(f) === toIso(t)) return fmt(f, true);
  if (f && t) return `${fmt(f, f.getFullYear() !== t.getFullYear())} to ${fmt(t, true)}`;
  if (f) return `Since ${fmt(f, true)}`;
  return `Until ${fmt(t!, true)}`;
}

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

function presets(): { label: string; range: () => DateRange }[] {
  const today = startOfDay(new Date());
  return [
    { label: "Today", range: () => ({ from: today, to: today }) },
    { label: "Last 7 days", range: () => ({ from: addDays(today, -6), to: today }) },
    { label: "Last 30 days", range: () => ({ from: addDays(today, -29), to: today }) },
    { label: "Last 90 days", range: () => ({ from: addDays(today, -89), to: today }) },
    { label: "This month", range: () => ({ from: new Date(today.getFullYear(), today.getMonth(), 1), to: today }) },
    {
      label: "Last month",
      range: () => ({ from: new Date(today.getFullYear(), today.getMonth() - 1, 1), to: new Date(today.getFullYear(), today.getMonth(), 0) }),
    },
  ];
}

interface Props {
  label: string;
  from?: string;
  to?: string;
  onChange: (from: string | null, to: string | null) => void;
}

/**
 * One button for a date range. Opens a popover with presets and a two-month
 * calendar: click a start day, then an end day (the range previews on hover),
 * then Apply. Presets apply at once.
 */
export function DateRangePicker({ label, from, to, onChange }: Props) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<DateRange | undefined>();
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  const active = !!(from || to);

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

  const commit = (r: DateRange | undefined) => {
    onChange(r?.from ? toIso(r.from) : null, r?.to ? toIso(r.to) : r?.from ? toIso(r.from) : null);
    setOpen(false);
  };

  const today = startOfDay(new Date());
  const defaultMonth = draft?.from ?? fromIso(from) ?? new Date(today.getFullYear(), today.getMonth() - 1, 1);

  return (
    <div className="drp" ref={ref}>
      <button
        type="button"
        className="drp__trigger"
        data-active={active}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          setDraft(from || to ? { from: fromIso(from), to: fromIso(to) } : undefined);
          setOpen((o) => !o);
        }}
      >
        <CalendarDays size={15} aria-hidden="true" />
        <span className="drp__label">{label}</span>
        <span className="drp__value">{rangeLabel(from, to)}</span>
      </button>
      {active && (
        <button type="button" className="icon-btn icon-btn--xs drp__clear" aria-label={`Clear ${label.toLowerCase()} range`} onClick={() => onChange(null, null)}>
          <X size={13} aria-hidden="true" />
        </button>
      )}

      {open && (
        <div id={id} role="dialog" aria-label={`${label} date range`} className="drp__panel">
          <ul className="drp__presets" aria-label="Quick ranges">
            {presets().map((p) => (
              <li key={p.label}>
                <button type="button" onClick={() => commit(p.range())}>
                  {p.label}
                </button>
              </li>
            ))}
            <li>
              <button type="button" onClick={() => commit(undefined)}>
                Any time
              </button>
            </li>
          </ul>
          <div className="drp__cal">
            <DayPicker
              mode="range"
              numberOfMonths={2}
              defaultMonth={defaultMonth}
              selected={draft}
              onSelect={setDraft}
              disabled={{ after: today }}
              endMonth={today}
              weekStartsOn={1}
              showOutsideDays
              components={{
                Chevron: ({ orientation }) => (orientation === "left" ? <ChevronLeft size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />),
              }}
              classNames={{
                root: "rdp",
                months: "rdp__months",
                month: "rdp__month",
                month_caption: "rdp__caption",
                caption_label: "rdp__caption-label",
                nav: "rdp__nav",
                button_previous: "icon-btn rdp__prev",
                button_next: "icon-btn rdp__next",
                month_grid: "rdp__grid",
                weekdays: "rdp__weekdays",
                weekday: "rdp__weekday",
                week: "rdp__week",
                day: "rdp__day",
                day_button: "rdp__day-btn",
                selected: "is-selected",
                range_start: "is-start",
                range_middle: "is-middle",
                range_end: "is-end",
                today: "is-today",
                outside: "is-outside",
                disabled: "is-disabled",
                hidden: "is-hidden",
              }}
            />
            <div className="drp__foot">
              <span className="drp__summary">{draft?.from ? rangeLabel(toIso(draft.from), draft.to ? toIso(draft.to) : toIso(draft.from)) : "Pick a start day, then an end day"}</span>
              <button type="button" className="btn btn--quiet btn--sm" onClick={() => setOpen(false)}>
                Cancel
              </button>
              <button type="button" className="btn btn--primary btn--sm" disabled={!draft?.from} onClick={() => commit(draft)}>
                Apply
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
