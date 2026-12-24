import React from 'react';
import { X } from 'lucide-react';

export const API = `${process.env.REACT_APP_BACKEND_URL}/api/platform/growth`;

export const errMsg = (e, fallback) => {
  const d = e?.response?.data?.detail;
  return typeof d === 'string' ? d : fallback;
};

export const STATUSES = [
  { id: 'new', label: 'New', cls: 'bg-zinc-500/15 text-zinc-600 dark:text-zinc-300' },
  { id: 'contacted', label: 'Contacted', cls: 'bg-sky-500/15 text-sky-700 dark:text-sky-300' },
  { id: 'replied', label: 'Replied', cls: 'bg-violet-500/15 text-violet-700 dark:text-violet-300' },
  { id: 'interested', label: 'Interested', cls: 'bg-amber-500/20 text-amber-700 dark:text-amber-300' },
  { id: 'demo', label: 'Demo booked', cls: 'bg-fuchsia-500/15 text-fuchsia-700 dark:text-fuchsia-300' },
  { id: 'won', label: 'Signed up', cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' },
  { id: 'not_interested', label: 'Not interested', cls: 'bg-rose-500/15 text-rose-700 dark:text-rose-300' },
];
export const statusOf = (id) => STATUSES.find((s) => s.id === id) || STATUSES[0];

export const Pill = ({ cls, children }) => (
  <span className={`inline-flex items-center whitespace-nowrap text-[11px] font-semibold px-2 py-0.5 rounded-full ${cls}`}>{children}</span>
);
export const StatusPill = ({ id }) => <Pill cls={statusOf(id).cls}>{statusOf(id).label}</Pill>;

export const num = (n) => Number(n || 0).toLocaleString('en-IN');
export const when = (iso) => (iso ? new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '');
export const day = (d) => (d ? new Date(`${d}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '');
export const localDate = (addDays = 0) => {
  const d = new Date(); d.setDate(d.getDate() + addDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export const field = 'w-full bg-background border border-border text-foreground rounded-lg px-3 h-10 text-sm focus:outline-none focus:border-primary/60';
export const area = 'w-full bg-background border border-border text-foreground rounded-lg p-3 text-sm focus:outline-none focus:border-primary/60';
export const card = 'rounded-2xl border border-border bg-card/60';

export const Label = ({ text, hint, children }) => (
  <label className="block space-y-1.5">
    <span className="text-xs font-semibold text-foreground/90">{text}</span>
    {children}
    {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
  </label>
);

/** Full screen on phones, a centred window on larger screens. */
export function Sheet({ title, onClose, children, footer, testId }) {
  React.useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', onKey); document.body.style.overflow = prev; };
  }, [onClose]);
  return (
    <div className="!m-0 fixed inset-0 z-50 bg-black/50 flex sm:items-center justify-center sm:p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={title} data-testid={testId} onClick={(e) => e.stopPropagation()}
        className="w-full sm:max-w-2xl h-full sm:h-auto sm:max-h-[90vh] bg-card border-border sm:border sm:rounded-2xl flex flex-col">
        <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-border">
          <h3 className="font-bold text-foreground truncate">{title}</h3>
          <button type="button" onClick={onClose} aria-label="Close" className="w-10 h-10 -mr-2 flex items-center justify-center text-muted-foreground hover:text-foreground"><X className="w-5 h-5" /></button>
        </div>
        <div className="flex-1 overflow-y-auto p-4 space-y-4">{children}</div>
        {footer && <div className="border-t border-border p-3 flex justify-end gap-2">{footer}</div>}
      </div>
    </div>
  );
}
