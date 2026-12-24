import React, { useCallback, useEffect, useRef, useState } from 'react';
import axios from 'axios';
import { Search, Upload, Plus, MapPin, Phone, Star, Loader2, SlidersHorizontal, CalendarClock, ChevronLeft, ChevronRight } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import LeadSheet from './LeadSheet';
import { API, Label, STATUSES, Sheet, StatusPill, card, day, errMsg, field, localDate, num } from './shared';

export const EMPTY = { q: '', city: '', status: '', category: '', listing: '', phone: '', min_reviews: 0, due: false };

function AddLead({ headers, onClose, onAdded }) {
  const [f, setF] = useState({ name: '', phone: '', city: '', area: '', address: '', maps_url: '' });
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try { await axios.post(`${API}/leads`, f, { headers }); toast.success('Lead added'); onAdded(); onClose(); }
    catch (e) { toast.error(errMsg(e, 'Could not add this lead')); }
    finally { setBusy(false); }
  };
  return (
    <Sheet title="Add a lead" onClose={onClose} footer={<Button disabled={busy || f.name.trim().length < 2} onClick={save}>Add lead</Button>}>
      {[['name', 'Salon name'], ['phone', 'Phone', 'tel'], ['city', 'City'], ['area', 'Area'], ['address', 'Address'], ['maps_url', 'Google Maps link', 'url']].map(([k, l, t]) => (
        <Label key={k} text={l}><input type={t || 'text'} value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} className={field} /></Label>
      ))}
    </Sheet>
  );
}

export default function LeadsPanel({ headers, overview, filters, setFilters, reload }) {
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState('reviews');
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState(filters.q);
  const [more, setMore] = useState(false);
  const [open, setOpen] = useState(null);
  const [adding, setAdding] = useState(false);
  const [picked, setPicked] = useState([]);
  const [imp, setImp] = useState(null);
  const file = useRef(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const n = ++seq.current;
    setLoading(true);
    try {
      const r = await axios.get(`${API}/leads`, { headers, params: { ...filters, sort, page } });
      if (n !== seq.current) return;
      setRows(r.data.rows); setTotal(r.data.total);
    } catch (e) { if (n === seq.current) toast.error(errMsg(e, 'Could not load leads')); }
    finally { if (n === seq.current) setLoading(false); }
  }, [headers, filters, sort, page]);
  useEffect(() => { load(); }, [load]);

  const set = useCallback((patch) => { setPage(1); setPicked([]); setFilters((f) => ({ ...f, ...patch })); }, [setFilters]);
  useEffect(() => {
    if (q === filters.q) return undefined;
    const t = setTimeout(() => set({ q }), 350);
    return () => clearTimeout(t);
  }, [q, filters.q, set]);

  // Follow a running import, also one started before this screen was opened.
  const running = overview?.running_import;
  useEffect(() => { if (running) setImp((i) => i || running); }, [running]);
  const importId = imp?.state === 'running' ? imp.id : null;
  useEffect(() => {
    if (!importId) return undefined;
    const t = setInterval(async () => {
      try {
        const d = (await axios.get(`${API}/import/${importId}`, { headers })).data;
        setImp(d);
        if (d.state !== 'running') { load(); reload(); }
      } catch { /* try again */ }
    }, 1500);
    return () => clearInterval(t);
  }, [importId, headers, load, reload]);

  const upload = async (f) => {
    if (!f) return;
    const body = new FormData(); body.append('file', f);
    setImp({ state: 'uploading' });
    try { setImp((await axios.post(`${API}/import`, body, { headers })).data); }
    catch (e) { setImp({ state: 'failed', error: errMsg(e, 'The upload failed. Try again.') }); }
    finally { if (file.current) file.current.value = ''; }
  };

  const bulk = async (status) => {
    try {
      const r = await axios.post(`${API}/leads/bulk-status`, { ids: picked, status }, { headers });
      toast.success(`${r.data.updated} updated`); setPicked([]); load(); reload();
    } catch (e) { toast.error(errMsg(e, 'Could not update')); }
  };
  const opts = (list) => (list || []).map((o) => <option key={o.value} value={o.value}>{o.value} ({num(o.count)})</option>);
  const pages = Math.max(1, Math.ceil(total / 50));
  const active = ['category', 'listing', 'phone'].filter((k) => filters[k]).length + (filters.min_reviews ? 1 : 0);
  const today = localDate();

  return (
    <div className="space-y-3">
      <input ref={file} type="file" accept=".xlsx,.csv" className="hidden" data-testid="growth-import-file" onChange={(e) => upload(e.target.files?.[0])} />
      <div className="flex gap-2">
        <div className="relative flex-1 min-w-0">
          <Search className="w-4 h-4 text-muted-foreground absolute left-3 top-3" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name, area, PIN or phone" aria-label="Search leads" className={`${field} pl-9`} data-testid="growth-search" />
        </div>
        <Button variant="outline" onClick={() => setAdding(true)} aria-label="Add a lead"><Plus className="w-4 h-4 sm:mr-1.5" /><span className="hidden sm:inline">Add</span></Button>
        <Button variant="outline" onClick={() => file.current?.click()} disabled={imp?.state === 'running' || imp?.state === 'uploading'} data-testid="growth-import"><Upload className="w-4 h-4 mr-1.5" />Import</Button>
      </div>

      {imp && (
        <div className={`${card} p-3 text-sm text-foreground`} role="status" data-testid="growth-import-status">
          {imp.state === 'uploading' && <span className="flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" />Uploading…</span>}
          {imp.state === 'running' && (
            <div className="space-y-2">
              <div>{imp.total ? `Adding salons: ${num(imp.done)} of ${num(imp.total)}` : 'Reading the file…'}</div>
              <div className="h-1.5 rounded-full bg-muted overflow-hidden"><div className="h-full bg-primary transition-all" style={{ width: `${imp.total ? (imp.done / imp.total) * 100 : 3}%` }} /></div>
            </div>
          )}
          {imp.state === 'done' && <div className="flex justify-between gap-3"><span>{num(imp.added)} salons added, {num(imp.updated)} already here and refreshed.</span><button type="button" className="font-semibold text-primary" onClick={() => setImp(null)}>OK</button></div>}
          {imp.state === 'failed' && <div className="flex justify-between gap-3"><span className="text-rose-600 dark:text-rose-300">{imp.error}</span><button type="button" className="font-semibold text-primary" onClick={() => setImp(null)}>OK</button></div>}
        </div>
      )}

      <div className="flex gap-2 overflow-x-auto pb-1 -mx-4 px-4 sm:mx-0 sm:px-0">
        {[{ id: '', label: 'All' }, ...STATUSES].map((s) => (
          <button key={s.id} type="button" onClick={() => set({ status: s.id })} aria-pressed={filters.status === s.id}
            className={`shrink-0 px-3 min-h-[36px] rounded-full text-xs font-semibold border ${filters.status === s.id ? 'bg-primary text-primary-foreground border-primary' : 'border-border text-foreground/80 hover:text-foreground'}`}>
            {s.label} {overview && num(s.id ? overview.by_status[s.id] : overview.total)}
          </button>
        ))}
        <button type="button" onClick={() => set({ due: !filters.due })} aria-pressed={filters.due}
          className={`shrink-0 inline-flex items-center gap-1.5 px-3 min-h-[36px] rounded-full text-xs font-semibold border ${filters.due ? 'bg-primary text-primary-foreground border-primary' : 'border-border text-foreground/80'}`}>
          <CalendarClock className="w-3.5 h-3.5" />Follow-ups due {overview && num(overview.follow_ups_due)}
        </button>
      </div>

      <div className="flex flex-wrap gap-2">
        <select value={filters.city} onChange={(e) => set({ city: e.target.value })} aria-label="City" className={`${field} !w-auto`}><option value="">All cities</option>{opts(overview?.cities)}</select>
        <select value={sort} onChange={(e) => { setSort(e.target.value); setPage(1); }} aria-label="Sort" className={`${field} !w-auto`}>
          <option value="reviews">Most reviews</option><option value="recent">Latest activity</option><option value="follow_up">Follow-up date</option><option value="name">Name</option>
        </select>
        <Button variant="outline" onClick={() => setMore(!more)} aria-expanded={more}><SlidersHorizontal className="w-4 h-4 mr-1.5" />Filters{active ? ` (${active})` : ''}</Button>
        {more && (
          <div className="w-full grid grid-cols-1 sm:grid-cols-4 gap-2">
            <select value={filters.category} onChange={(e) => set({ category: e.target.value })} aria-label="Category" className={field}><option value="">All categories</option>{opts(overview?.categories)}</select>
            <select value={filters.listing} onChange={(e) => set({ listing: e.target.value })} aria-label="Google Maps status" className={field}><option value="">Any Maps status</option>{opts(overview?.listings)}</select>
            <select value={filters.phone} onChange={(e) => set({ phone: e.target.value })} aria-label="Phone" className={field}><option value="">Any phone</option><option value="mobile">Mobile number</option><option value="any">Has a phone</option><option value="none">No phone</option></select>
            <select value={filters.min_reviews} onChange={(e) => set({ min_reviews: Number(e.target.value) })} aria-label="Reviews" className={field}><option value={0}>Any reviews</option>{[10, 50, 100, 500].map((n) => <option key={n} value={n}>{n}+ reviews</option>)}</select>
          </div>
        )}
      </div>

      {picked.length > 0 && (
        <div className={`${card} p-2 pl-3 flex items-center gap-2 text-sm`}>
          <span className="flex-1 text-foreground font-semibold">{picked.length} selected</span>
          <select value="" onChange={(e) => bulk(e.target.value)} aria-label="Change status" className={`${field} !w-auto`}><option value="" disabled>Change status…</option>{STATUSES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select>
          <Button variant="ghost" size="sm" onClick={() => setPicked([])}>Clear</Button>
        </div>
      )}

      <div className={`${card} overflow-hidden`} aria-busy={loading}>
        {loading && rows.length === 0 ? <div className="py-16 flex justify-center"><Loader2 className="w-6 h-6 animate-spin text-primary" /></div>
          : rows.length === 0 ? (
            <div className="py-14 px-6 text-center text-sm text-muted-foreground space-y-3">
              {overview?.total === 0
                ? <><p>No leads yet. Import your salon Excel file to start.</p><Button onClick={() => file.current?.click()}><Upload className="w-4 h-4 mr-1.5" />Import Excel</Button></>
                : <><p>No leads match these filters.</p><Button variant="outline" onClick={() => { setQ(''); set(EMPTY); }}>Clear filters</Button></>}
            </div>
          ) : (
            <ul className={`divide-y divide-border ${loading ? 'opacity-60' : ''}`} data-testid="growth-leads">
              {rows.map((r) => (
                <li key={r.id} className="flex items-center gap-1 pr-2 hover:bg-muted/40">
                  <label className="pl-3 pr-2 py-5 cursor-pointer"><input type="checkbox" className="accent-primary w-4 h-4 block" aria-label={`Select ${r.name}`} checked={picked.includes(r.id)} onChange={(e) => setPicked((p) => (e.target.checked ? [...p, r.id] : p.filter((x) => x !== r.id)))} /></label>
                  <button type="button" onClick={() => setOpen(r.id)} className="flex-1 min-w-0 text-left py-3">
                    <div className="flex items-center gap-2"><span className="font-semibold text-sm text-foreground truncate">{r.name}</span><StatusPill id={r.status} /></div>
                    <div className="text-xs text-muted-foreground truncate mt-0.5">{[r.area, r.city].filter(Boolean).join(', ')}{r.phone_display ? ` · ${r.phone_display}` : ' · no phone'}</div>
                    <div className="text-xs text-muted-foreground flex flex-wrap items-center gap-x-3 mt-0.5">
                      {r.rating ? <span className="inline-flex items-center gap-1"><Star className="w-3 h-3 text-amber-500" />{r.rating} ({num(r.reviews)})</span> : <span>No reviews</span>}
                      {r.follow_up_on && <span className={r.follow_up_on <= today ? 'text-rose-600 dark:text-rose-300 font-semibold' : ''}>Follow up {day(r.follow_up_on)}</span>}
                      {r.listing && r.listing !== 'Hours listed' && <span className="text-amber-700 dark:text-amber-300">{/may be/i.test(r.listing) ? 'May be closed' : r.listing}</span>}
                      {r.opted_out && <span className="text-rose-600 dark:text-rose-300">Do not message</span>}
                    </div>
                  </button>
                  {r.phone && <a href={`tel:${r.phone}`} aria-label={`Call ${r.name}`} className="w-10 h-10 shrink-0 flex items-center justify-center rounded-lg text-primary hover:bg-primary/10"><Phone className="w-4 h-4" /></a>}
                  {r.maps_url && <a href={r.maps_url} target="_blank" rel="noopener noreferrer" aria-label={`${r.name} on Google Maps`} className="w-10 h-10 shrink-0 flex items-center justify-center rounded-lg text-primary hover:bg-primary/10"><MapPin className="w-4 h-4" /></a>}
                </li>
              ))}
            </ul>
          )}
      </div>

      {total > 0 && (
        <div className="flex items-center justify-between text-sm text-muted-foreground">
          <span>{num(total)} leads</span>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="icon" aria-label="Previous page" disabled={page <= 1} onClick={() => { setPicked([]); setPage(page - 1); }}><ChevronLeft className="w-4 h-4" /></Button>
            <span>{num(page)} of {num(pages)}</span>
            <Button variant="outline" size="icon" aria-label="Next page" disabled={page >= pages} onClick={() => { setPicked([]); setPage(page + 1); }}><ChevronRight className="w-4 h-4" /></Button>
          </div>
        </div>
      )}
      {open && <LeadSheet id={open} headers={headers} onClose={() => setOpen(null)} onChanged={() => { load(); reload(); }} />}
      {adding && <AddLead headers={headers} onClose={() => setAdding(false)} onAdded={() => { load(); reload(); }} />}
    </div>
  );
}
