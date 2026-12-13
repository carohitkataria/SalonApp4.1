/**
 * Platform Admin — WhatsApp inbox.
 * Every message on SalonHub's default WhatsApp number: outgoing sends (tagged
 * with the salon that sent them) and customer replies. The owner can reply
 * (free text inside WhatsApp's 24-hour window, an approved template outside it)
 * and start new conversations.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import axios from 'axios';
import {
  Loader2, Search, Send, Plus, ArrowLeft, Check, CheckCheck, AlertCircle, Clock,
  Building2, Shield, Bot, FileText, Inbox, RefreshCw, MessageSquare, X, Activity, CheckCircle2, XCircle,
} from 'lucide-react';
import { toast } from 'sonner';

const API = `${process.env.REACT_APP_BACKEND_URL}/api/platform/wa-inbox`;
const errMsg = (e, fb) => e?.response?.data?.detail || fb;

const fmtTime = (iso) => {
  if (!iso) return '';
  const d = new Date(iso); const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
};
const fmtDay = (iso) => new Date(iso).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const fmtClock = (iso) => new Date(iso).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
const prettyPhone = (p) => {
  const d = String(p || '').replace(/\D/g, '');
  return d.length === 12 && d.startsWith('91') ? `+91 ${d.slice(2, 7)} ${d.slice(7)}` : (p || '');
};
const initials = (t) => {
  const n = (t.customer_name || '').trim();
  if (n) return n.split(/\s+/).slice(0, 2).map((x) => x[0]).join('').toUpperCase();
  return String(t.customer_phone || '').slice(-2);
};
const hoursLeft = (iso) => {
  if (!iso) return 0;
  return Math.max(0, 24 - (Date.now() - new Date(iso).getTime()) / 3600000);
};

const ago = (iso) => {
  if (!iso) return 'never';
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
};

function CheckRow({ ok, warn, children }) {
  const Icon = ok ? CheckCircle2 : (warn ? AlertCircle : XCircle);
  const col = ok ? 'text-emerald-600' : (warn ? 'text-amber-600' : 'text-rose-600');
  return <div className="flex items-start gap-2 text-sm"><Icon className={`w-4 h-4 mt-0.5 flex-none ${col}`} /><div className="text-foreground/90">{children}</div></div>;
}

/* Connection check: is Meta calling our webhook, and where did messages go? */
function ConnectionCheck({ diag, onClose, onRefresh }) {
  if (!diag) return null;
  const never = !diag.last_webhook_at;
  const toSalon = (diag.recent || []).flatMap((h) => h.changes || []).filter((c) => c.messages > 0 && c.routed_to !== 'platform');
  const platformConn = (diag.salon_numbers || []).find((c) => c.is_platform_number);
  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-start justify-center p-4 overflow-y-auto" onClick={onClose}>
      <div className="w-full max-w-3xl bg-card border border-border rounded-2xl p-5 space-y-4 my-8" onClick={(e) => e.stopPropagation()} data-testid="wa-diag">
        <div className="flex items-center justify-between">
          <h3 className="font-bold text-foreground flex items-center gap-2"><Activity className="w-5 h-5 text-primary" />WhatsApp connection check</h3>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onRefresh} className="p-1.5 rounded-md text-muted-foreground hover:text-foreground" title="Check again"><RefreshCw className="w-4 h-4" /></button>
            <button type="button" onClick={onClose} className="text-muted-foreground"><X className="w-4 h-4" /></button>
          </div>
        </div>
        <div className="space-y-2">
          <CheckRow ok={!never}>
            {never
              ? <><b>Meta has never called SalonHub&apos;s webhook.</b> Messages sent to your number don&apos;t reach this server yet (fix below).</>
              : <>Meta last called the webhook <b>{ago(diag.last_webhook_at)}</b> · {diag.webhooks_24h} calls in 24 h, {diag.messages_24h} with customer messages.</>}
          </CheckRow>
          <CheckRow ok={diag.verify_token_set}>Webhook verify token {diag.verify_token_set ? 'is set on the server' : <b>is not set on the server (META_WA_WEBHOOK_VERIFY_TOKEN)</b>}.</CheckRow>
          <CheckRow ok={diag.platform_number_set && diag.access_token_set} warn>
            Default number {diag.platform_number_set ? <>is set (ID {diag.platform_number_id})</> : <b>is not set (META_WA_PHONE_NUMBER_ID)</b>}
            {diag.access_token_set ? '' : <> · <b>access token missing (META_WA_ACCESS_TOKEN)</b></>}.
          </CheckRow>
          {platformConn && (
            <CheckRow warn>The default number is also connected to <b>{platformConn.salon_name}</b>. Its messages still come to this inbox.</CheckRow>
          )}
          {toSalon.length > 0 && (
            <CheckRow warn><b>Recent customer messages went to a salon&apos;s own number</b> ({[...new Set(toSalon.map((c) => c.routed_label))].join(', ')}). Those show in that salon&apos;s Messages screen, not here. If that number should be SalonHub&apos;s default number, set META_WA_PHONE_NUMBER_ID to it on the server.</CheckRow>
          )}
        </div>

        {never && (
          <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-sm text-foreground space-y-2">
            <div className="font-bold">Fix: point Meta at SalonHub</div>
            <ol className="list-decimal pl-5 space-y-1">
              <li>Open <b>developers.facebook.com → My Apps → your app → WhatsApp → Configuration</b>.</li>
              <li>Under <b>Webhook</b>, click <b>Edit</b>. Callback URL: <code className="px-1 rounded bg-muted">{diag.callback_url}</code>. Verify token: the value of <code className="px-1 rounded bg-muted">META_WA_WEBHOOK_VERIFY_TOKEN</code> in SalonHub&apos;s server settings. Click <b>Verify and save</b>. (If it still shows an old Emergent address, that is why messages are missing.)</li>
              <li>Under <b>Webhook fields</b>, click <b>Manage</b> and <b>Subscribe</b> to <b>messages</b>.</li>
              <li>Send &ldquo;hi&rdquo; to the number again and click <RefreshCw className="w-3.5 h-3.5 inline" /> above. The call appears in the list below within seconds.</li>
            </ol>
          </div>
        )}

        <div>
          <div className="text-xs uppercase tracking-wider font-bold text-muted-foreground mb-2">Latest webhook calls</div>
          {(diag.recent || []).length === 0 ? <div className="text-sm text-muted-foreground">None yet.</div> : (
            <div className="border border-border rounded-xl overflow-hidden text-xs">
              <div className="grid grid-cols-[110px_1fr_90px_1.3fr] gap-2 px-3 py-2 bg-muted/50 font-bold text-muted-foreground"><span>When</span><span>Number</span><span>Content</span><span>Went to</span></div>
              {(diag.recent || []).slice(0, 12).flatMap((h, i) => (h.changes?.length ? h.changes : [{}]).map((c, j) => (
                <div key={`${i}-${j}`} className="grid grid-cols-[110px_1fr_90px_1.3fr] gap-2 px-3 py-2 border-t border-border/60">
                  <span className="text-muted-foreground">{ago(h.received_at)}</span>
                  <span>{c.display_phone_number || c.phone_number_id || '–'}</span>
                  <span>{c.messages ? `${c.messages} msg` : ''}{c.messages && c.statuses ? ' · ' : ''}{c.statuses ? `${c.statuses} status` : ''}{!c.messages && !c.statuses ? (c.field || 'other') : ''}</span>
                  <span className={c.routed_to === 'platform' ? 'text-emerald-600 font-semibold' : 'text-amber-600 font-semibold'}>{c.routed_label || '–'}</span>
                </div>
              )))}
            </div>
          )}
        </div>

        {(diag.salon_numbers || []).length > 0 && (
          <div>
            <div className="text-xs uppercase tracking-wider font-bold text-muted-foreground mb-2">Numbers connected to salons</div>
            <div className="flex flex-wrap gap-2">
              {diag.salon_numbers.map((c) => (
                <span key={c.salon_id} className="text-xs px-2.5 py-1 rounded-full border border-border bg-background">
                  <b>{c.salon_name}</b> · ID {c.phone_number_id}{c.display_name ? ` · ${c.display_name}` : ''}{c.is_platform_number ? ' · default number' : ''}
                </span>
              ))}
            </div>
          </div>
        )}

        {(diag.salon_inbound || []).length > 0 && (
          <div>
            <div className="text-xs uppercase tracking-wider font-bold text-muted-foreground mb-2">Latest messages to salons&apos; own numbers</div>
            <div className="space-y-1 text-xs">
              {diag.salon_inbound.map((m, i) => (
                <div key={i} className="flex gap-2"><span className="text-muted-foreground w-24 flex-none">{ago(m.created_at)}</span><span className="font-semibold">{m.salon_name}</span><span className="text-muted-foreground truncate">{m.customer_name || m.customer_phone}: {m.text}</span></div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function Ticks({ status }) {
  if (status === 'read') return <CheckCheck className="w-3.5 h-3.5 text-sky-400" />;
  if (status === 'delivered') return <CheckCheck className="w-3.5 h-3.5 opacity-70" />;
  if (status === 'failed') return <AlertCircle className="w-3.5 h-3.5 text-rose-400" />;
  if (status === 'mock') return <Clock className="w-3.5 h-3.5 opacity-60" />;
  return <Check className="w-3.5 h-3.5 opacity-70" />;
}

function SenderTag({ m }) {
  if (m.sent_by === 'platform_admin') {
    return <span className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300"><Shield className="w-3 h-3" />Platform{m.admin_name ? ` · ${m.admin_name}` : ''}</span>;
  }
  if (m.salon_name || m.salon_id) {
    return <span className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-primary/20 text-primary"><Building2 className="w-3 h-3" />{m.salon_name || m.salon_id}</span>;
  }
  return <span className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-muted text-muted-foreground"><Bot className="w-3 h-3" />System</span>;
}

export default function WhatsAppInboxTab({ headers, onUnread }) {
  const [summary, setSummary] = useState(null);
  const [threads, setThreads] = useState([]);
  const [loadingThreads, setLoadingThreads] = useState(true);
  const [q, setQ] = useState('');
  const [view, setView] = useState('all');
  const [salonFilter, setSalonFilter] = useState('');
  const [active, setActive] = useState(null); // customer_phone
  const [conv, setConv] = useState(null); // {thread, messages}
  const [loadingConv, setLoadingConv] = useState(false);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [useTemplate, setUseTemplate] = useState(false);
  const [templates, setTemplates] = useState([]);
  const [tplName, setTplName] = useState('');
  const [tplParams, setTplParams] = useState([]);
  const [newOpen, setNewOpen] = useState(false);
  const [newPhone, setNewPhone] = useState('');
  const endRef = useRef(null);
  const [diag, setDiag] = useState(null);
  const [diagOpen, setDiagOpen] = useState(false);
  const loadDiag = useCallback(async () => {
    try { const r = await axios.get(`${API}/diagnostics`, { headers }); setDiag(r.data); } catch { /* keep last */ }
  }, [headers]);
  useEffect(() => { loadDiag(); }, [loadDiag]);

  const loadSummary = useCallback(async () => {
    try { const r = await axios.get(`${API}/summary`, { headers }); setSummary(r.data); onUnread?.(r.data.unread_threads || 0); }
    catch { /* keep last */ }
  }, [headers, onUnread]);

  const loadThreads = useCallback(async (quiet) => {
    if (!quiet) setLoadingThreads(true);
    try {
      const r = await axios.get(`${API}/threads`, { headers, params: { q, view, salon_id: salonFilter } });
      setThreads(r.data.threads || []);
    } catch (e) { if (!quiet) toast.error(errMsg(e, 'Could not load conversations')); }
    finally { setLoadingThreads(false); }
  }, [headers, q, view, salonFilter]);

  const loadConv = useCallback(async (phone, quiet) => {
    if (!phone) return;
    if (!quiet) setLoadingConv(true);
    try {
      const r = await axios.get(`${API}/threads/${encodeURIComponent(phone)}/messages`, { headers });
      setConv(r.data);
      if ((r.data.thread?.unread_count || 0) > 0) {
        await axios.post(`${API}/threads/${encodeURIComponent(phone)}/read`, {}, { headers });
        setThreads((ts) => ts.map((t) => (t.customer_phone === phone ? { ...t, unread_count: 0 } : t)));
        loadSummary();
      }
    } catch (e) { if (!quiet) toast.error(errMsg(e, 'Could not load messages')); }
    finally { setLoadingConv(false); }
  }, [headers, loadSummary]);

  useEffect(() => { loadSummary(); axios.get(`${API}/templates`, { headers }).then((r) => setTemplates(r.data.templates || [])).catch(() => {}); }, [headers, loadSummary]);
  useEffect(() => { const t = setTimeout(() => loadThreads(), 250); return () => clearTimeout(t); }, [loadThreads]);
  useEffect(() => { if (active) loadConv(active); }, [active, loadConv]);
  // live refresh
  useEffect(() => {
    const t = setInterval(() => { loadThreads(true); loadSummary(); if (active) loadConv(active, true); }, 10000);
    return () => clearInterval(t);
  }, [loadThreads, loadSummary, loadConv, active]);
  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }); }, [conv?.messages?.length, active]);

  const windowOpen = !!conv?.thread?.window_open;
  useEffect(() => { setUseTemplate(!windowOpen); }, [windowOpen, active]);

  const tpl = useMemo(() => templates.find((t) => t.name === tplName), [templates, tplName]);
  useEffect(() => { setTplParams(Array.from({ length: tpl?.params || 0 }, () => '')); }, [tpl]);
  const tplPreview = useMemo(() => {
    if (!tpl?.body) return '';
    return tpl.body.replace(/\{\{(\d+)\}\}/g, (m, n) => tplParams[Number(n) - 1] || m);
  }, [tpl, tplParams]);

  const send = async () => {
    if (!active) return;
    const body = useTemplate
      ? { to: active, template_name: tplName, lang_code: tpl?.lang_code || 'en', params: tplParams }
      : { to: active, text };
    if (useTemplate && !tplName) return toast.error('Choose a template');
    if (useTemplate && tplParams.some((p) => !p.trim())) return toast.error('Fill in every template field');
    if (!useTemplate && !text.trim()) return;
    setSending(true);
    try {
      const r = await axios.post(`${API}/send`, body, { headers });
      if (r.data.status === 'mock') toast.message('Saved, but not delivered: the default WhatsApp number is not connected on this server.');
      setText(''); setTplParams((ps) => ps.map(() => ''));
      await loadConv(active, true); loadThreads(true);
    } catch (e) { toast.error(errMsg(e, 'Message not sent')); }
    finally { setSending(false); }
  };

  const startNew = () => {
    const d = newPhone.replace(/\D/g, '');
    if (d.length < 10) return toast.error('Enter a 10-digit mobile number');
    const phone = `+${d.length === 10 ? `91${d}` : d}`;
    setNewOpen(false); setNewPhone(''); setActive(phone);
  };

  const thread = conv?.thread;
  const grouped = useMemo(() => {
    const out = []; let day = '';
    for (const m of conv?.messages || []) {
      const d = new Date(m.created_at).toDateString();
      if (d !== day) { out.push({ sep: fmtDay(m.created_at), key: `d-${d}` }); day = d; }
      out.push(m);
    }
    return out;
  }, [conv]);

  return (
    <div className="space-y-3" data-testid="wa-inbox-tab">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <h2 className="text-lg font-bold text-foreground flex items-center gap-2"><Inbox className="w-5 h-5 text-primary" /> WhatsApp inbox</h2>
          <p className="text-xs text-muted-foreground/80">Every message on SalonHub&apos;s default WhatsApp number. Outgoing messages show the salon that sent them.</p>
        </div>
        <div className="flex items-center gap-2 text-xs">
          {diag && (
            <button type="button" onClick={() => { loadDiag(); setDiagOpen(true); }} data-testid="wa-diag-open"
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full font-bold ${diag.last_webhook_at ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-rose-500/15 text-rose-700 dark:text-rose-300'}`}
              title="WhatsApp connection check">
              <Activity className="w-3.5 h-3.5" />{diag.last_webhook_at ? `Meta webhook: ${ago(diag.last_webhook_at)}` : 'No messages from Meta yet: check connection'}
            </button>
          )}
          {summary && <span className="px-2.5 py-1 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-bold">{summary.unread_threads} unread</span>}
          {summary && <span className="px-2.5 py-1 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 font-bold">{summary.needs_reply} awaiting reply</span>}
          <button type="button" onClick={() => setNewOpen(true)} className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-primary text-primary-foreground font-bold" data-testid="wa-new-message"><Plus className="w-4 h-4" />New message</button>
        </div>
      </div>
      {summary && !summary.platform_number_configured && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-700 dark:text-amber-300 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 flex-none" /> The default WhatsApp number isn&apos;t connected on this server (META_WA_PHONE_NUMBER_ID / META_WA_ACCESS_TOKEN), so messages are saved here but not delivered.
        </div>
      )}

      <div className="bg-card/60 border border-border rounded-2xl overflow-hidden grid md:grid-cols-[340px_1fr]" style={{ height: 'calc(100vh - 210px)', minHeight: 520 }}>
        {/* Conversations */}
        <div className={`${active ? 'hidden md:flex' : 'flex'} flex-col border-r border-border min-h-0`}>
          <div className="p-3 space-y-2 border-b border-border">
            <div className="flex items-center gap-2 bg-background border border-border rounded-lg px-3 py-2">
              <Search className="w-4 h-4 text-muted-foreground" />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, number, message or salon" className="flex-1 bg-transparent text-sm outline-none text-foreground" data-testid="wa-search" />
            </div>
            <div className="flex items-center gap-1">
              {[['all', 'All'], ['unread', 'Unread'], ['needs_reply', 'Awaiting reply']].map(([k, l]) => (
                <button key={k} type="button" onClick={() => setView(k)} className={`px-2.5 py-1 rounded-md text-xs font-bold ${view === k ? 'bg-primary/15 text-primary' : 'text-muted-foreground hover:text-foreground'}`} data-testid={`wa-view-${k}`}>{l}</button>
              ))}
              <button type="button" onClick={() => { loadThreads(); loadSummary(); }} className="ml-auto p-1.5 rounded-md text-muted-foreground hover:text-foreground" title="Refresh"><RefreshCw className="w-3.5 h-3.5" /></button>
            </div>
            <select value={salonFilter} onChange={(e) => setSalonFilter(e.target.value)} className="w-full bg-background border border-border text-foreground text-xs rounded-lg px-2 h-8" data-testid="wa-salon-filter">
              <option value="">All salons</option>
              {(summary?.salons || []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </div>
          <div className="flex-1 overflow-y-auto">
            {loadingThreads ? <div className="py-16 flex justify-center"><Loader2 className="w-5 h-5 animate-spin text-primary" /></div>
              : threads.length === 0 ? <div className="py-16 px-6 text-center text-sm text-muted-foreground">No conversations{q || view !== 'all' || salonFilter ? ' match these filters' : ' yet. Messages sent from or to the default number appear here'}.</div>
              : threads.map((t) => (
                <button key={t.customer_phone} type="button" onClick={() => setActive(t.customer_phone)} data-testid="wa-thread"
                  className={`w-full text-left px-3 py-3 flex gap-3 border-b border-border/50 hover:bg-muted/40 ${active === t.customer_phone ? 'bg-primary/10' : ''}`}>
                  <span className="w-10 h-10 rounded-full bg-primary/15 text-primary font-bold text-sm flex items-center justify-center flex-none">{initials(t)}</span>
                  <span className="flex-1 min-w-0">
                    <span className="flex items-center gap-2">
                      <span className={`truncate text-sm ${t.unread_count ? 'font-bold text-foreground' : 'font-semibold text-foreground/90'}`}>{t.customer_name || prettyPhone(t.customer_phone)}</span>
                      <span className={`ml-auto text-[11px] flex-none ${t.unread_count ? 'text-emerald-600 font-bold' : 'text-muted-foreground'}`}>{fmtTime(t.last_at)}</span>
                    </span>
                    <span className="flex items-center gap-1.5 mt-0.5">
                      {t.last_direction === 'out' && <span className="text-muted-foreground flex-none"><Ticks status={t.last_status} /></span>}
                      <span className={`truncate text-xs ${t.unread_count ? 'text-foreground' : 'text-muted-foreground'}`}>{t.last_text}</span>
                      {t.unread_count > 0 && <span className="ml-auto flex-none min-w-[18px] h-[18px] px-1 rounded-full bg-emerald-500 text-white text-[10px] font-bold flex items-center justify-center">{t.unread_count}</span>}
                    </span>
                    {t.last_salon_name && <span className="mt-1 inline-flex items-center gap-1 text-[10px] font-semibold text-primary/90"><Building2 className="w-3 h-3" />{t.last_salon_name}{(t.salon_ids || []).length > 1 ? ` +${t.salon_ids.length - 1}` : ''}</span>}
                  </span>
                </button>
              ))}
          </div>
        </div>

        {/* Conversation */}
        <div className={`${active ? 'flex' : 'hidden md:flex'} flex-col min-h-0`}>
          {!active ? (
            <div className="flex-1 flex flex-col items-center justify-center text-center text-muted-foreground gap-2 p-6">
              <MessageSquare className="w-10 h-10 opacity-40" />
              <div className="text-sm">Choose a conversation, or start a new message.</div>
            </div>
          ) : (
            <>
              <div className="px-4 py-3 border-b border-border flex items-center gap-3">
                <button type="button" className="md:hidden p-1 -ml-1 text-muted-foreground" onClick={() => setActive(null)}><ArrowLeft className="w-5 h-5" /></button>
                <span className="w-9 h-9 rounded-full bg-primary/15 text-primary font-bold text-sm flex items-center justify-center">{initials(thread || { customer_phone: active })}</span>
                <div className="min-w-0">
                  <div className="font-bold text-foreground text-sm truncate" data-testid="wa-conv-title">{thread?.customer_name || prettyPhone(active)}</div>
                  <div className="text-[11px] text-muted-foreground">{thread?.customer_name ? prettyPhone(active) : 'WhatsApp'}</div>
                </div>
                <span className={`ml-auto text-[11px] font-bold px-2 py-1 rounded-full ${windowOpen ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-muted text-muted-foreground'}`} data-testid="wa-window">
                  {windowOpen ? `Reply window open · ${Math.floor(hoursLeft(thread?.last_inbound_at))}h left` : 'Template only (no reply in 24h)'}
                </span>
              </div>
              <div className="flex-1 overflow-y-auto px-4 py-4 space-y-2 bg-background/40">
                {loadingConv && !conv ? <div className="py-16 flex justify-center"><Loader2 className="w-5 h-5 animate-spin text-primary" /></div>
                  : grouped.length === 0 ? <div className="py-16 text-center text-sm text-muted-foreground">No messages yet. Send a template to start the conversation.</div>
                  : grouped.map((m) => m.sep ? (
                    <div key={m.key} className="flex justify-center"><span className="text-[10px] uppercase tracking-wider font-bold text-muted-foreground bg-muted/60 rounded-full px-3 py-1">{m.sep}</span></div>
                  ) : (
                    <div key={m.id} className={`flex ${m.direction === 'out' ? 'justify-end' : 'justify-start'}`} data-testid={`wa-msg-${m.direction}`}>
                      <div className={`max-w-[75%] rounded-2xl px-3.5 py-2 text-sm shadow-sm ${m.direction === 'out' ? 'bg-primary/20 border border-primary/30 text-foreground rounded-br-md' : 'bg-card border border-border text-foreground rounded-bl-md'}`}>
                        {m.direction === 'out' && <div className="mb-1"><SenderTag m={m} /></div>}
                        {m.direction === 'in' && m.salon_name && <div className="mb-1 text-[10px] font-semibold text-muted-foreground flex items-center gap-1"><Building2 className="w-3 h-3" />Replying to {m.salon_name}</div>}
                        {m.kind === 'template' && <div className="text-[10px] font-bold uppercase tracking-wide text-muted-foreground flex items-center gap-1 mb-0.5"><FileText className="w-3 h-3" />{m.template_name}</div>}
                        <div className="whitespace-pre-wrap break-words">{m.kind === 'template' ? m.text.replace(/^\[Template: [^\]]+\]\s?/, '') || '(template)' : m.text}</div>
                        {m.media_type && <div className="mt-1 text-[11px] text-muted-foreground">Attachment: {m.media_type}{m.media_filename ? ` · ${m.media_filename}` : ''}</div>}
                        {m.status === 'failed' && m.error && <div className="mt-1 text-[11px] text-rose-600 dark:text-rose-300">Not delivered: {m.error}</div>}
                        <div className="mt-1 flex items-center justify-end gap-1 text-[10px] text-muted-foreground">
                          {fmtClock(m.created_at)}{m.direction === 'out' && <Ticks status={m.status} />}
                        </div>
                      </div>
                    </div>
                  ))}
                <div ref={endRef} />
              </div>
              {/* Composer */}
              <div className="border-t border-border p-3 space-y-2">
                <div className="flex items-center gap-1 text-xs">
                  <button type="button" disabled={!windowOpen} onClick={() => setUseTemplate(false)} className={`px-2.5 py-1 rounded-md font-bold ${!useTemplate ? 'bg-primary/15 text-primary' : 'text-muted-foreground'} disabled:opacity-40`} title={windowOpen ? '' : 'Free text is allowed only within 24 hours of the customer’s last message'}>Message</button>
                  <button type="button" onClick={() => setUseTemplate(true)} className={`px-2.5 py-1 rounded-md font-bold ${useTemplate ? 'bg-primary/15 text-primary' : 'text-muted-foreground'}`} data-testid="wa-use-template">Template</button>
                  {!windowOpen && <span className="ml-2 text-muted-foreground">WhatsApp allows only approved templates until the customer replies.</span>}
                </div>
                {useTemplate ? (
                  <div className="space-y-2">
                    <select value={tplName} onChange={(e) => setTplName(e.target.value)} className="w-full bg-background border border-border text-foreground text-sm rounded-lg px-2 h-9" data-testid="wa-template-select">
                      <option value="">{templates.length ? 'Choose an approved template…' : 'No templates in the Template library yet'}</option>
                      {templates.map((t) => <option key={`${t.name}-${t.lang_code}`} value={t.name}>{t.label} ({t.lang_code})</option>)}
                    </select>
                    {tplParams.length > 0 && (
                      <div className="grid sm:grid-cols-2 gap-2">
                        {tplParams.map((v, i) => (
                          <input key={i} value={v} onChange={(e) => setTplParams((ps) => ps.map((p, j) => (j === i ? e.target.value : p)))} placeholder={`Value for {{${i + 1}}}`} className="bg-background border border-border rounded-lg px-3 h-9 text-sm text-foreground" />
                        ))}
                      </div>
                    )}
                    {tplPreview && <div className="text-xs text-muted-foreground bg-background/60 border border-border rounded-lg px-3 py-2 whitespace-pre-wrap">{tplPreview}</div>}
                    <div className="flex justify-end"><button type="button" onClick={send} disabled={sending || !tplName} className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary text-primary-foreground font-bold text-sm disabled:opacity-50" data-testid="wa-send-template">{sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}Send template</button></div>
                  </div>
                ) : (
                  <div className="flex items-end gap-2">
                    <textarea value={text} onChange={(e) => setText(e.target.value)} rows={2} placeholder="Type a reply… (Enter to send, Shift+Enter for a new line)" data-testid="wa-composer"
                      onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }}
                      className="flex-1 resize-none bg-background border border-border rounded-xl px-3 py-2 text-sm text-foreground outline-none focus:border-primary" />
                    <button type="button" onClick={send} disabled={sending || !text.trim()} className="h-10 w-10 rounded-xl bg-primary text-primary-foreground flex items-center justify-center disabled:opacity-50" data-testid="wa-send">{sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}</button>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {diagOpen && <ConnectionCheck diag={diag} onClose={() => setDiagOpen(false)} onRefresh={loadDiag} />}

      {newOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={() => setNewOpen(false)}>
          <div className="w-full max-w-sm bg-card border border-border rounded-2xl p-5 space-y-3" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between"><h3 className="font-bold text-foreground">New WhatsApp message</h3><button type="button" onClick={() => setNewOpen(false)} className="text-muted-foreground"><X className="w-4 h-4" /></button></div>
            <p className="text-xs text-muted-foreground">Sent from SalonHub&apos;s default number. The first message must be an approved template.</p>
            <input autoFocus value={newPhone} onChange={(e) => setNewPhone(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && startNew()} placeholder="Mobile number, e.g. 98765 43210" className="w-full bg-background border border-border rounded-lg px-3 h-10 text-sm text-foreground" data-testid="wa-new-phone" />
            <div className="flex justify-end gap-2"><button type="button" onClick={() => setNewOpen(false)} className="px-3 py-2 text-sm text-muted-foreground">Cancel</button><button type="button" onClick={startNew} className="px-4 py-2 rounded-lg bg-primary text-primary-foreground font-bold text-sm" data-testid="wa-new-start">Continue</button></div>
          </div>
        </div>
      )}
    </div>
  );
}
