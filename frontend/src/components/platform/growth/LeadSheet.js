import React, { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import { Phone, MessageCircle, MapPin, Globe, Star, Loader2, BellOff, Pencil } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { API, STATUSES, StatusPill, Sheet, area, day, errMsg, field, localDate, num, when } from './shared';

const Action = ({ icon: Icon, label, href, onClick, newTab }) => (
  <a href={href} onClick={onClick} {...(newTab ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
    className={`flex-1 min-w-0 flex flex-col items-center gap-1 py-2.5 rounded-xl border border-border text-xs font-semibold ${href ? 'text-foreground hover:bg-muted/60' : 'opacity-40 pointer-events-none text-muted-foreground'}`}>
    <Icon className="w-5 h-5 text-primary" />{label}
  </a>
);

export default function LeadSheet({ id, headers, onClose, onChanged }) {
  const [data, setData] = useState(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [phone, setPhone] = useState(null); // editing when not null

  const load = useCallback(async () => {
    try { setData((await axios.get(`${API}/leads/${id}`, { headers })).data); }
    catch (e) { toast.error(errMsg(e, 'Could not open this lead')); onClose(); }
  }, [id, headers, onClose]);
  useEffect(() => { load(); }, [load]);

  const save = async (fn, fallback) => {
    setBusy(true);
    try { await fn(); await load(); onChanged(); return true; }
    catch (e) { toast.error(errMsg(e, fallback)); return false; }
    finally { setBusy(false); }
  };
  const patch = (body) => save(() => axios.patch(`${API}/leads/${id}`, body, { headers }), 'Could not save');
  const log = (type, text = '') => save(() => axios.post(`${API}/leads/${id}/activities`, { type, text }, { headers }), 'Could not save');

  const d = data?.lead;
  const digits = (d?.phone || '').replace(/\D/g, '');
  const timeline = data ? [
    ...data.activities,
    ...data.messages.map((m) => ({ id: m.id, at: m.created_at, type: 'message', by: m.direction === 'in' ? 'Salon' : 'You (WhatsApp)', text: m.text, status: m.status })),
  ].filter((a) => a.type !== 'reply').sort((a, b) => (a.at < b.at ? 1 : -1)) : [];

  return (
    <Sheet title={d?.name || 'Lead'} onClose={onClose} testId="growth-lead">
      {!d ? <div className="py-16 flex justify-center"><Loader2 className="w-6 h-6 animate-spin text-primary" /></div> : (
        <>
          <div className="space-y-1.5 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill id={d.status} />
              {d.category && <span className="text-muted-foreground">{d.category}</span>}
              {d.rating ? <span className="inline-flex items-center gap-1 text-muted-foreground"><Star className="w-3.5 h-3.5 text-amber-500" />{d.rating} ({num(d.reviews)})</span> : null}
            </div>
            <div className="text-foreground/90">{d.address || [d.area, d.city].filter(Boolean).join(', ') || 'No address'}</div>
            {phone === null ? (
              <div className="flex items-center gap-2">
                <span className="font-semibold text-foreground">{d.phone_display || 'No phone number'}</span>
                <button type="button" onClick={() => setPhone(d.phone_display || '')} aria-label="Edit phone number" className="p-2 text-muted-foreground hover:text-foreground"><Pencil className="w-4 h-4" /></button>
              </div>
            ) : (
              <div className="flex gap-2">
                <input autoFocus type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} aria-label="Phone number" className={field} />
                <Button disabled={busy} onClick={async () => { if (await patch({ phone })) setPhone(null); }}>Save</Button>
                <Button variant="ghost" onClick={() => setPhone(null)}>Cancel</Button>
              </div>
            )}
            {d.listing && d.listing !== 'Hours listed' && <div className="text-xs font-semibold text-amber-700 dark:text-amber-300">Google Maps: {d.listing.toLowerCase()}</div>}
            {d.opted_out && <div className="text-xs font-semibold text-rose-600 dark:text-rose-300">Asked not to be messaged. Campaigns skip this salon.</div>}
          </div>

          <div className="flex gap-2">
            <Action icon={Phone} label="Call" href={d.phone ? `tel:${d.phone}` : undefined} onClick={() => log('call')} />
            <Action icon={MessageCircle} label="WhatsApp" newTab href={d.is_mobile && !d.opted_out ? `https://wa.me/${digits}` : undefined} onClick={() => log('whatsapp')} />
            <Action icon={MapPin} label="Maps" newTab href={d.maps_url || undefined} />
            {d.website && <Action icon={Globe} label="Website" newTab href={d.website} />}
          </div>

          <div>
            <div className="text-xs font-semibold text-foreground/90 mb-2">Status</div>
            <div className="flex flex-wrap gap-2">
              {STATUSES.map((s) => (
                <button key={s.id} type="button" disabled={busy} onClick={() => s.id !== d.status && patch({ status: s.id })} aria-pressed={s.id === d.status}
                  className={`px-3 min-h-[36px] rounded-full text-xs font-semibold border ${s.id === d.status ? `${s.cls} border-current` : 'border-border text-muted-foreground hover:text-foreground'}`}>{s.label}</button>
              ))}
            </div>
          </div>

          <div>
            <div className="text-xs font-semibold text-foreground/90 mb-2">Follow up {d.follow_up_on ? `on ${day(d.follow_up_on)}` : ''}</div>
            <div className="flex flex-wrap items-center gap-2">
              {[['Tomorrow', 1], ['In 3 days', 3], ['In a week', 7]].map(([l, n]) => (
                <Button key={l} size="sm" variant="outline" disabled={busy} onClick={() => patch({ follow_up_on: localDate(n) })}>{l}</Button>
              ))}
              <input type="date" aria-label="Follow-up date" value={d.follow_up_on || ''} onChange={(e) => patch({ follow_up_on: e.target.value })} className={`${field} !w-auto`} />
              {d.follow_up_on && <Button size="sm" variant="ghost" disabled={busy} onClick={() => patch({ follow_up_on: '' })}>Clear</Button>}
            </div>
          </div>

          <div className="space-y-2">
            <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={2000} placeholder="Add a note: who you spoke to, what they need" aria-label="Note" className={area} />
            <div className="flex justify-between">
              {!d.opted_out
                ? <Button size="sm" variant="ghost" disabled={busy} onClick={() => window.confirm(`Never message ${d.name} from campaigns again?`) && patch({ opted_out: true })}><BellOff className="w-4 h-4 mr-1.5" />Do not message</Button>
                : <span />}
              <Button size="sm" disabled={busy || !note.trim()} onClick={async () => { if (await log('note', note)) setNote(''); }}>Save note</Button>
            </div>
          </div>

          <div>
            <div className="text-xs font-semibold text-foreground/90 mb-2">History</div>
            {timeline.length === 0 ? <div className="text-sm text-muted-foreground">Nothing yet. Calls, notes, messages and status changes show here.</div> : (
              <ul className="space-y-3">
                {timeline.map((a) => (
                  <li key={a.id} className="text-sm">
                    <div className="text-foreground whitespace-pre-wrap break-words">{a.text}</div>
                    <div className="text-xs text-muted-foreground">{when(a.at)} · {a.by}{a.type === 'message' && a.status !== 'received' ? ` · ${a.status}` : ''}</div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </Sheet>
  );
}
