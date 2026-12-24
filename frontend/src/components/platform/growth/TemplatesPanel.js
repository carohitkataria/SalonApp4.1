import React, { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import { Loader2, Plus, RefreshCw, ExternalLink, Reply } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { API, Label, Pill, Sheet, area, card, errMsg, field } from './shared';

const VARS = [['name', 'Salon name', 'Glow Unisex Salon'], ['area', 'Area', 'Sector 14'], ['city', 'City', 'Gurgaon']];
const STATE = {
  draft: ['Waiting for your approval', 'bg-amber-500/20 text-amber-700 dark:text-amber-300'],
  submitting: ['Sending to Meta', 'bg-sky-500/15 text-sky-700 dark:text-sky-300'],
  pending: ['In review at Meta', 'bg-sky-500/15 text-sky-700 dark:text-sky-300'],
  approved: ['Approved by Meta', 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'],
  rejected: ['Rejected by Meta', 'bg-rose-500/15 text-rose-700 dark:text-rose-300'],
};
const stateOf = (s) => STATE[s] || [`Meta: ${s.replace(/_/g, ' ')}`, 'bg-rose-500/15 text-rose-700 dark:text-rose-300'];
const fill = (t) => t.body.replace(/\{\{(\d+)\}\}/g, (m, n) => VARS.find((v) => v[0] === t.vars[n - 1])?.[2] || m);

/** The message as the salon will see it. */
export function Bubble({ t }) {
  return (
    <div className="rounded-xl bg-[#E5DDD5] dark:bg-[#0B141A] p-3">
      <div className="max-w-sm rounded-lg bg-white dark:bg-[#202C33] text-[#111B21] dark:text-[#E9EDEF] text-sm shadow-sm">
        <div className="p-3 whitespace-pre-wrap break-words">{fill(t)}<div className="mt-2 text-xs opacity-60">{t.footer}</div></div>
        {[...t.quick_replies.filter(Boolean).map((b) => [Reply, b]), ...(t.url_text ? [[ExternalLink, t.url_text]] : [])].map(([Icon, b]) => (
          <div key={b} className="border-t border-black/10 dark:border-white/10 py-2 text-center font-medium text-[#027EB5] dark:text-[#53BDEB] flex items-center justify-center gap-1.5"><Icon className="w-3.5 h-3.5" />{b}</div>
        ))}
      </div>
    </div>
  );
}

function Editor({ t, headers, onClose, onSaved }) {
  const [f, setF] = useState(t);
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const save = async () => {
    setBusy(true);
    const body = { ...f, quick_replies: f.quick_replies.map((b) => b.trim()).filter(Boolean) };
    try {
      if (t.id) await axios.put(`${API}/templates/${t.id}`, body, { headers });
      else await axios.post(`${API}/templates`, body, { headers });
      toast.success('Draft saved'); onSaved(); onClose();
    } catch (e) { toast.error(errMsg(e, 'Check the fields: the name needs small letters, numbers and _ only')); }
    finally { setBusy(false); }
  };
  const addVar = (v) => setF({ ...f, vars: [...f.vars, v], body: `${f.body} {{${f.vars.length + 1}}}` });
  return (
    <Sheet title={t.id ? 'Edit draft' : 'New template'} onClose={onClose} footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button disabled={busy} onClick={save}>Save draft</Button></>}>
      <div className="grid sm:grid-cols-2 gap-3">
        <Label text="Title" hint="Only you see this"><input className={field} value={f.title} onChange={set('title')} maxLength={80} /></Label>
        <Label text="Name at Meta" hint="Small letters, numbers and _"><input className={field} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_') })} maxLength={60} /></Label>
        <Label text="Language"><select className={field} value={f.lang} onChange={set('lang')}><option value="en">English</option><option value="hi">Hindi</option></select></Label>
      </div>
      <Label text="Message"><textarea className={area} rows={7} value={f.body} onChange={set('body')} maxLength={1024} /></Label>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        Insert:
        {VARS.filter((v) => !f.vars.includes(v[0])).map((v) => <Button key={v[0]} type="button" size="sm" variant="outline" onClick={() => addVar(v[0])}>{v[1]}</Button>)}
        {f.vars.length > 0 && <span>{f.vars.map((v, i) => `{{${i + 1}}} = ${VARS.find((x) => x[0] === v)[1]}`).join(', ')} <button type="button" className="font-semibold text-primary" onClick={() => setF({ ...f, vars: f.vars.slice(0, -1), body: f.body.replaceAll(`{{${f.vars.length}}}`, '') })}>Remove last</button></span>}
      </div>
      <Label text="Footer" hint="Must tell people they can reply STOP"><input className={field} value={f.footer} onChange={set('footer')} maxLength={60} /></Label>
      <div className="grid sm:grid-cols-3 gap-3">
        {[0, 1, 2].map((i) => <Label key={i} text={`Reply button ${i + 1}`}><input className={field} maxLength={25} value={f.quick_replies[i] || ''} onChange={(e) => { const q = [0, 1, 2].map((j) => f.quick_replies[j] || ''); q[i] = e.target.value; setF({ ...f, quick_replies: q }); }} /></Label>)}
      </div>
      <div className="grid sm:grid-cols-2 gap-3">
        <Label text="Link button"><input className={field} value={f.url_text} onChange={set('url_text')} maxLength={25} /></Label>
        <Label text="Link address"><input className={field} type="url" value={f.url} onChange={set('url')} /></Label>
      </div>
      <Bubble t={f} />
    </Sheet>
  );
}

export default function TemplatesPanel({ headers, isOwner, reload }) {
  const [rows, setRows] = useState(null);
  const [edit, setEdit] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const [busy, setBusy] = useState('');

  const load = useCallback(async () => {
    try { setRows((await axios.get(`${API}/templates`, { headers })).data.templates); }
    catch (e) { toast.error(errMsg(e, 'Could not load templates')); setRows((r) => r || []); }
  }, [headers]);
  useEffect(() => { load(); }, [load]);

  const act = async (id, fn, ok, fallback) => {
    setBusy(id);
    try { await fn(); if (ok) toast.success(ok); } catch (e) { toast.error(errMsg(e, fallback)); }
    finally { setBusy(''); await load(); reload(); }
  };
  const submit = async () => {
    const t = confirm; setConfirm(null);
    await act(t.id, () => axios.post(`${API}/templates/${t.id}/submit`, {}, { headers }), 'Approved and sent to Meta for review', 'Could not send to Meta');
  };
  const test = (t) => {
    const phone = window.prompt('Send a test to which mobile number? (10 digits)');
    if (phone) act(t.id, () => axios.post(`${API}/templates/${t.id}/test`, { phone }, { headers }), 'Test sent', 'Could not send the test');
  };
  const copy = (t) => setEdit({ title: `${t.title} copy`, name: `${t.name.slice(0, 54)}_copy`, lang: t.lang, body: t.body, vars: t.vars, footer: t.footer, quick_replies: t.quick_replies, url_text: t.url_text, url: t.url });

  if (!rows) return <div className="py-16 flex justify-center"><Loader2 className="w-6 h-6 animate-spin text-primary" /></div>;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground max-w-xl">Read each message, then approve it. SalonHub sends it to Meta, and you can use it once Meta approves.</p>
        <div className="flex gap-2">
          <Button variant="outline" disabled={!!busy} onClick={() => act('refresh', () => axios.post(`${API}/templates/refresh`, {}, { headers }), 'Checked with Meta', 'Could not check with Meta')}><RefreshCw className={`w-4 h-4 mr-1.5 ${busy === 'refresh' ? 'animate-spin' : ''}`} />Check status</Button>
          <Button onClick={() => setEdit({ title: '', name: '', lang: 'en', body: '', vars: [], footer: 'Reply STOP to opt out', quick_replies: ['Yes, show me', 'Not interested'], url_text: '', url: '' })}><Plus className="w-4 h-4 mr-1.5" />New</Button>
        </div>
      </div>
      <div className="grid md:grid-cols-2 xl:grid-cols-3 gap-4 items-start">
        {rows.map((t) => {
          const [label, cls] = stateOf(t.status);
          const mine = t.status === 'draft' || t.status === 'rejected';
          return (
            <div key={t.id} className={`${card} p-4 space-y-3`} data-testid={`growth-template-${t.name}`}>
              <div className="flex items-start justify-between gap-2"><div className="font-bold text-sm text-foreground">{t.title}</div><Pill cls={cls}>{label}</Pill></div>
              <Bubble t={t} />
              {t.reason && <div className="text-xs text-rose-600 dark:text-rose-300">{t.reason}</div>}
              <div className="flex flex-wrap gap-2">
                {t.status === 'draft' && isOwner && <Button size="sm" disabled={!!busy} onClick={() => setConfirm(t)} data-testid="growth-approve">{busy === t.id ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Approve and send to Meta'}</Button>}
                {t.status === 'approved' && <Button size="sm" variant="outline" disabled={!!busy} onClick={() => test(t)}>Send a test</Button>}
                {mine ? <Button size="sm" variant="outline" disabled={!!busy} onClick={() => setEdit(t)}>Edit</Button> : <Button size="sm" variant="ghost" onClick={() => copy(t)}>Make a copy</Button>}
                {mine && <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => window.confirm(`Delete “${t.title}”?`) && act(t.id, () => axios.delete(`${API}/templates/${t.id}`, { headers }), 'Deleted', 'Could not delete')}>Delete</Button>}
              </div>
            </div>
          );
        })}
      </div>
      {edit && <Editor t={edit} headers={headers} onClose={() => setEdit(null)} onSaved={load} />}
      {confirm && (
        <Sheet title="Approve this message?" onClose={() => setConfirm(null)} footer={<><Button variant="ghost" onClick={() => setConfirm(null)}>Not yet</Button><Button onClick={submit} data-testid="growth-approve-confirm">Approve and send to Meta</Button></>}>
          <Bubble t={confirm} />
          <p className="text-sm text-muted-foreground">It goes to Meta as a marketing template called “{confirm.name}”. The text can&apos;t be changed while Meta reviews it. No salon is messaged until you start a campaign.</p>
        </Sheet>
      )}
    </div>
  );
}
