import React, { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import { Loader2, Plus, Pause, Play, Square, AlertTriangle, CheckCircle2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Bubble } from './TemplatesPanel';
import { API, Label, Pill, STATUSES, Sheet, card, errMsg, field, num, when } from './shared';

const STATE = {
  running: ['Sending', 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'],
  paused: ['Paused', 'bg-amber-500/20 text-amber-700 dark:text-amber-300'],
  stopped: ['Stopped', 'bg-zinc-500/15 text-zinc-600 dark:text-zinc-300'],
  done: ['Finished', 'bg-sky-500/15 text-sky-700 dark:text-sky-300'],
};
const hour = (h) => `${h % 12 || 12} ${h < 12 ? 'am' : 'pm'}`;

function NewCampaign({ headers, overview, onClose, onStarted }) {
  const [templates, setTemplates] = useState(null);
  const [f, setF] = useState({ name: '', template_id: '', max_recipients: 50, include_maybe_closed: false, filters: { status: 'new', city: '', category: '', q: '', min_reviews: 0 } });
  const [prev, setPrev] = useState(null);
  const [busy, setBusy] = useState(false);
  const setFl = (p) => setF({ ...f, filters: { ...f.filters, ...p } });

  useEffect(() => {
    axios.get(`${API}/templates`, { headers }).then((r) => {
      const ok = r.data.templates.filter((t) => t.status === 'approved');
      setTemplates(ok); if (ok[0]) setF((x) => ({ ...x, template_id: ok[0].id }));
    }).catch((e) => { toast.error(errMsg(e, 'Could not load templates')); setTemplates([]); });
  }, [headers]);

  const key = JSON.stringify([f.filters, f.max_recipients, f.include_maybe_closed]);
  useEffect(() => {
    let live = true;
    setPrev(null);
    const [filters, max_recipients, include_maybe_closed] = JSON.parse(key);
    if (!(max_recipients >= 1 && max_recipients <= 2000)) return undefined;
    const t = setTimeout(() => axios.post(`${API}/campaigns/preview`, { name: 'preview', template_id: '-', filters, max_recipients, include_maybe_closed }, { headers })
      .then((r) => { if (live) setPrev(r.data); }).catch((e) => { if (live) toast.error(errMsg(e, 'Could not count leads')); }), 350);
    return () => { live = false; clearTimeout(t); };
  }, [key, headers]);

  const start = async () => {
    if (!window.confirm(`Send this WhatsApp message to ${num(prev.will_send)} salons from SalonHub's main number?`)) return;
    setBusy(true);
    try { await axios.post(`${API}/campaigns`, f, { headers }); toast.success('Campaign started'); onStarted(); onClose(); }
    catch (e) { toast.error(errMsg(e, 'Could not start the campaign')); }
    finally { setBusy(false); }
  };
  const t = templates?.find((x) => x.id === f.template_id);
  if (templates && !templates.length) {
    return <Sheet title="New campaign" onClose={onClose}><p className="text-sm text-foreground">No approved template yet. Open <b>Templates</b>, approve a draft and wait for Meta to accept it.</p></Sheet>;
  }
  return (
    <Sheet title="New campaign" onClose={onClose} footer={<Button disabled={busy || !t || !prev?.will_send || f.name.trim().length < 2} onClick={start} data-testid="growth-campaign-start">{prev ? `Send to ${num(prev.will_send)} salons` : 'Counting…'}</Button>}>
      <Label text="Campaign name"><input className={field} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={80} placeholder="Gurgaon intro, January" /></Label>
      <Label text="Message"><select className={field} value={f.template_id} onChange={(e) => setF({ ...f, template_id: e.target.value })}>{(templates || []).map((x) => <option key={x.id} value={x.id}>{x.title}</option>)}</select></Label>
      {t && <Bubble t={t} />}
      <div className="grid sm:grid-cols-2 gap-3">
        <Label text="City"><select className={field} value={f.filters.city} onChange={(e) => setFl({ city: e.target.value })}><option value="">All cities</option>{(overview?.cities || []).map((c) => <option key={c.value} value={c.value}>{c.value}</option>)}</select></Label>
        <Label text="Area, name or PIN"><input className={field} value={f.filters.q} onChange={(e) => setFl({ q: e.target.value })} placeholder="Any" /></Label>
        <Label text="Lead status"><select className={field} value={f.filters.status} onChange={(e) => setFl({ status: e.target.value })}>{STATUSES.filter((s) => !['won', 'not_interested'].includes(s.id)).map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select></Label>
        <Label text="Category"><select className={field} value={f.filters.category} onChange={(e) => setFl({ category: e.target.value })}><option value="">All categories</option>{(overview?.categories || []).map((c) => <option key={c.value} value={c.value}>{c.value}</option>)}</select></Label>
        <Label text="Google reviews"><select className={field} value={f.filters.min_reviews} onChange={(e) => setFl({ min_reviews: Number(e.target.value) })}><option value={0}>Any</option>{[10, 50, 100, 500].map((n) => <option key={n} value={n}>{n} or more</option>)}</select></Label>
        <Label text="Send to at most" hint="Salons with the most reviews first"><input type="number" min={1} max={2000} className={field} value={f.max_recipients} onChange={(e) => setF({ ...f, max_recipients: Number(e.target.value) })} /></Label>
      </div>
      <label className="flex items-center gap-2 text-sm text-foreground"><input type="checkbox" className="accent-primary w-4 h-4" checked={f.include_maybe_closed} onChange={(e) => setF({ ...f, include_maybe_closed: e.target.checked })} />Include salons that may be closed</label>
      {prev && (
        <div className={`${card} p-3 text-sm text-foreground`}>
          <b>{num(prev.matching)}</b> salons can be messaged. This campaign sends to <b>{num(prev.will_send)}</b>{prev.will_send ? <>, over about {num(prev.days)} {prev.days === 1 ? 'day' : 'days'}.</> : '.'}
          <div className="text-xs text-muted-foreground mt-1">Left out: landlines, closed salons, SalonHub customers, people who opted out, and numbers messaged in the last 30 days.</div>
        </div>
      )}
    </Sheet>
  );
}

function Recipients({ c, headers, onClose }) {
  const [rows, setRows] = useState(null);
  useEffect(() => { axios.get(`${API}/campaigns/${c.id}/recipients`, { headers }).then((r) => setRows(r.data.rows)).catch((e) => { toast.error(errMsg(e, 'Could not load')); setRows([]); }); }, [c.id, headers]);
  return (
    <Sheet title={c.name} onClose={onClose}>
      {!rows ? <Loader2 className="w-6 h-6 animate-spin text-primary mx-auto" /> : (
        <ul className="divide-y divide-border text-sm">
          {rows.map((r) => (
            <li key={r.id} className="py-2.5 flex justify-between gap-3">
              <div className="min-w-0"><div className="font-semibold text-foreground truncate">{r.name}</div><div className="text-xs text-muted-foreground">{r.phone}{r.area ? ` · ${r.area}` : ''}</div>{r.error && <div className="text-xs text-rose-600 dark:text-rose-300">{r.error}</div>}</div>
              <div className="text-right text-xs shrink-0"><div className="font-semibold text-foreground capitalize">{r.replied_at ? 'Replied' : r.status}</div><div className="text-muted-foreground">{when(r.sent_at)}</div></div>
            </li>
          ))}
        </ul>
      )}
    </Sheet>
  );
}

function Sending({ headers, overview, reload }) {
  const [wa, setWa] = useState(null);
  const [f, setF] = useState(null);
  useEffect(() => { axios.get(`${API}/whatsapp`, { headers }).then((r) => setWa(r.data)).catch(() => setWa({ connected: false, error: 'Could not check the connection' })); }, [headers]);
  const s = overview?.settings;
  const save = async () => {
    try { await axios.put(`${API}/settings`, f, { headers }); toast.success('Saved'); setF(null); reload(); }
    catch (e) { toast.error(errMsg(e, 'Check the numbers and try again')); }
  };
  return (
    <div className={`${card} p-4 text-sm space-y-2`} data-testid="growth-whatsapp">
      <div className="flex items-start gap-2">
        {!wa ? <Loader2 className="w-4 h-4 mt-0.5 animate-spin" /> : wa.connected ? <CheckCircle2 className="w-4 h-4 mt-0.5 text-emerald-600" /> : <AlertTriangle className="w-4 h-4 mt-0.5 text-rose-600" />}
        <div className="text-foreground">
          {!wa ? 'Checking your WhatsApp number…' : wa.connected
            ? <>Sending from <b>{wa.number}</b>{wa.name ? ` (${wa.name})` : ''}{wa.quality && wa.quality !== 'UNKNOWN' ? <> · Meta quality rating: <b className={wa.quality === 'GREEN' ? 'text-emerald-600' : 'text-rose-600'}>{wa.quality.toLowerCase()}</b></> : ''}</>
            : <>WhatsApp isn&apos;t ready: {wa.error}</>}
        </div>
      </div>
      {s && !f && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
          <span>{num(overview.sent_today)} of {num(s.daily_limit)} sent today, between {hour(s.start_hour)} and {hour(s.end_hour)}</span>
          {overview.is_owner && <button type="button" className="font-semibold text-primary" onClick={() => setF(s)}>Change</button>}
        </div>
      )}
      {f && (
        <div className="space-y-3 pt-2">
          <div className="grid grid-cols-3 gap-2">
            <Label text="Per day"><input type="number" min={1} max={1000} className={field} value={f.daily_limit} onChange={(e) => setF({ ...f, daily_limit: Number(e.target.value) })} /></Label>
            <Label text="From"><select className={field} value={f.start_hour} onChange={(e) => setF({ ...f, start_hour: Number(e.target.value) })}>{[8, 9, 10, 11, 12].map((h) => <option key={h} value={h}>{hour(h)}</option>)}</select></Label>
            <Label text="Until"><select className={field} value={f.end_hour} onChange={(e) => setF({ ...f, end_hour: Number(e.target.value) })}>{[16, 17, 18, 19, 20, 21].map((h) => <option key={h} value={h}>{hour(h)}</option>)}</select></Label>
          </div>
          <p className="text-xs text-muted-foreground">Salons&apos; booking messages use this number too. If many people block or report it, Meta can limit it for everyone, so raise the limit slowly while the quality rating stays green.</p>
          <div className="flex gap-2"><Button size="sm" onClick={save}>Save</Button><Button size="sm" variant="ghost" onClick={() => setF(null)}>Cancel</Button></div>
        </div>
      )}
    </div>
  );
}

export default function CampaignsPanel({ headers, overview, reload }) {
  const [rows, setRows] = useState(null);
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState(null);
  const load = useCallback(async (quiet) => {
    try { setRows((await axios.get(`${API}/campaigns`, { headers })).data.campaigns); }
    catch (e) { if (quiet !== true) toast.error(errMsg(e, 'Could not load campaigns')); setRows((r) => r || []); }
  }, [headers]);
  useEffect(() => { load(); const t = setInterval(() => load(true), 30000); return () => clearInterval(t); }, [load]);
  const act = async (c, a) => {
    if (a === 'stop' && !window.confirm(`Stop “${c.name}”? The remaining salons won't be messaged.`)) return;
    try { await axios.post(`${API}/campaigns/${c.id}/${a}`, {}, { headers }); } catch (e) { toast.error(errMsg(e, 'Could not change this campaign')); }
    load();
  };
  return (
    <div className="space-y-4">
      <Sending headers={headers} overview={overview} reload={reload} />
      <div className="flex justify-end">{overview?.is_owner && <Button onClick={() => setCreating(true)} data-testid="growth-new-campaign"><Plus className="w-4 h-4 mr-1.5" />New campaign</Button>}</div>
      {!rows ? <div className="py-16 flex justify-center"><Loader2 className="w-6 h-6 animate-spin text-primary" /></div> : rows.length === 0 ? <div className={`${card} py-14 text-center text-sm text-muted-foreground`}>No campaigns yet.</div> : rows.map((c) => (
        <div key={c.id} className={`${card} p-4 space-y-3`}>
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0"><div className="font-bold text-foreground truncate">{c.name}</div><div className="text-xs text-muted-foreground">{c.template_title} · {when(c.created_at)}</div></div>
            <Pill cls={STATE[c.status][1]}>{STATE[c.status][0]}</Pill>
          </div>
          {c.reason && <div className="text-sm text-amber-700 dark:text-amber-300">{c.reason}</div>}
          <dl className="grid grid-cols-3 sm:grid-cols-6 gap-2 text-center">
            {[['Waiting', 'queued'], ['Sent', 'sent'], ['Delivered', 'delivered'], ['Read', 'read'], ['Replied', 'replied'], ['Failed', 'failed']].map(([l, k]) => (
              <div key={k} className="rounded-lg bg-background/60 py-2"><dd className="text-lg font-bold text-foreground">{num(c.stats[k])}</dd><dt className="text-xs text-muted-foreground">{l}</dt></div>
            ))}
          </dl>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => setOpen(c)}>See salons</Button>
            {c.status === 'running' && <Button size="sm" variant="outline" onClick={() => act(c, 'pause')}><Pause className="w-4 h-4 mr-1.5" />Pause</Button>}
            {c.status === 'paused' && overview?.is_owner && <Button size="sm" onClick={() => act(c, 'resume')}><Play className="w-4 h-4 mr-1.5" />Resume</Button>}
            {['running', 'paused'].includes(c.status) && <Button size="sm" variant="ghost" onClick={() => act(c, 'stop')}><Square className="w-4 h-4 mr-1.5" />Stop</Button>}
          </div>
        </div>
      ))}
      {creating && <NewCampaign headers={headers} overview={overview} onClose={() => setCreating(false)} onStarted={() => { load(); reload(); }} />}
      {open && <Recipients c={open} headers={headers} onClose={() => setOpen(null)} />}
    </div>
  );
}
