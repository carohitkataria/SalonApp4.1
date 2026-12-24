/**
 * Platform Admin — Growth: SalonHub's own sales CRM.
 * Leads and their status, WhatsApp templates the owner approves and sends to
 * Meta, and campaigns from SalonHub's main number. Backend: growth_crm.py.
 */
import React, { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import { toast } from 'sonner';
import InstallAppButton from '@/components/InstallAppButton';
import LeadsPanel, { EMPTY } from './growth/LeadsPanel';
import TemplatesPanel from './growth/TemplatesPanel';
import CampaignsPanel from './growth/CampaignsPanel';
import { API, card, errMsg, num } from './growth/shared';

const TABS = [['leads', 'Leads'], ['templates', 'Templates'], ['campaigns', 'Campaigns']];

export default function GrowthTab({ headers }) {
  const [tab, setTab] = useState('leads');
  const [overview, setOverview] = useState(null);
  const [filters, setFilters] = useState(EMPTY);
  const reload = useCallback(async () => {
    try { setOverview((await axios.get(`${API}/overview`, { headers })).data); }
    catch (e) { toast.error(errMsg(e, 'Could not load Growth')); }
  }, [headers]);
  useEffect(() => { reload(); }, [reload]);

  const o = overview;
  return (
    <div className="space-y-4" data-testid="growth-tab">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-lg font-bold text-foreground">Growth</h2>
        <InstallAppButton admin label="Install admin app" className="inline-flex items-center gap-1.5 px-3 h-10 rounded-lg border border-border text-sm font-semibold text-foreground" />
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {[['Leads', o?.total], ['Can get WhatsApp', o?.whatsapp_ready], ['Interested or demo', o && o.by_status.interested + o.by_status.demo], ['Signed up', o?.by_status.won]].map(([l, v]) => (
          <div key={l} className={`${card} px-4 py-3`}><div className="text-xl font-bold text-foreground">{o ? num(v) : '–'}</div><div className="text-xs text-muted-foreground">{l}</div></div>
        ))}
      </div>
      <div role="tablist" className="flex border-b border-border">
        {TABS.map(([id, l]) => (
          <button key={id} role="tab" aria-selected={tab === id} type="button" onClick={() => { setTab(id); reload(); }} data-testid={`growth-tab-${id}`}
            className={`flex-1 sm:flex-none sm:px-6 h-11 text-sm font-semibold border-b-2 -mb-px ${tab === id ? 'border-primary text-primary' : 'border-transparent text-muted-foreground hover:text-foreground'}`}>{l}</button>
        ))}
      </div>
      {tab === 'leads' && <LeadsPanel headers={headers} overview={o} filters={filters} setFilters={setFilters} reload={reload} />}
      {tab === 'templates' && <TemplatesPanel headers={headers} isOwner={!!o?.is_owner} reload={reload} />}
      {tab === 'campaigns' && <CampaignsPanel headers={headers} overview={o} reload={reload} />}
    </div>
  );
}
