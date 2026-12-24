/**
 * "Install app" button: adds SalonHub to the desktop / Start menu / dock (or
 * the home screen on phones) so it opens in its own window like software.
 */
import React, { useEffect, useState } from 'react';
import { Download, Share, PlusSquare, MoreVertical, X } from 'lucide-react';
import { installMode, onInstallChange, promptInstall } from '@/lib/pwaInstall';

export default function InstallAppButton({ className = '', style, label = 'Install app', compact = false, admin = false }) {
  // On /platform pages index.html swaps in the admin manifest, so the same install gives the admin app.
  const app = admin ? 'SalonHub Admin' : 'SalonHub';
  const [mode, setMode] = useState(installMode);
  const [help, setHelp] = useState(null); // 'ios' | 'manual'

  useEffect(() => onInstallChange(() => setMode(installMode())), []);
  if (mode === 'installed') return null;

  const click = async () => {
    if (mode === 'prompt') {
      await promptInstall();
      setMode(installMode());
    } else {
      setHelp(mode);
    }
  };

  return (
    <>
      <button type="button" onClick={click} className={className} style={style} data-testid="install-app"
        title={`Install ${app} on this computer or phone: it opens in its own window like software`}>
        <Download size={16} strokeWidth={2.2} />{!compact && <span>{label}</span>}
      </button>
      {help && (
        <div role="dialog" aria-modal="true" data-testid="install-help"
          style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(20,14,40,.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}
          onClick={() => setHelp(null)}>
          <div onClick={(e) => e.stopPropagation()}
            style={{ background: '#fff', color: '#1D1B2C', borderRadius: 18, padding: '22px 22px 18px', width: '100%', maxWidth: 380, boxShadow: '0 20px 50px rgba(20,10,60,.25)', fontFamily: 'inherit' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 14 }}>
              <img src={admin ? '/icons/admin-192.png' : '/icons/icon-192.png'} alt="" width={44} height={44} style={{ borderRadius: 12 }} />
              <div style={{ flex: 1 }}>
                <div style={{ fontWeight: 800, fontSize: 16 }}>Install {app}</div>
                <div style={{ fontSize: 12.5, color: '#6B6880' }}>Opens in its own window, like an app</div>
              </div>
              <button type="button" onClick={() => setHelp(null)} aria-label="Close" style={{ border: 0, background: 'transparent', cursor: 'pointer', color: '#6B6880' }}><X size={18} /></button>
            </div>
            {help === 'ios' ? (
              <ol style={{ margin: 0, paddingLeft: 20, fontSize: 14, lineHeight: 1.7, listStyle: 'decimal' }}>
                <li>Tap the <b>Share</b> button <Share size={14} style={{ display: 'inline', verticalAlign: '-2px' }} /> at the bottom of Safari.</li>
                <li>Choose <b>Add to Home Screen</b> <PlusSquare size={14} style={{ display: 'inline', verticalAlign: '-2px' }} />.</li>
                <li>Tap <b>Add</b>. {app} appears on your home screen.</li>
              </ol>
            ) : (
              <ol style={{ margin: 0, paddingLeft: 20, fontSize: 14, lineHeight: 1.7, listStyle: 'decimal' }}>
                <li>Open this page in <b>Google Chrome</b> or <b>Microsoft Edge</b>.</li>
                <li>Click the install icon at the right end of the address bar, or open the menu <MoreVertical size={14} style={{ display: 'inline', verticalAlign: '-2px' }} /> and choose <b>Cast, save and share → Install page as app</b> (Chrome) or <b>Apps → Install this site as an app</b> (Edge).</li>
                <li>Click <b>Install</b>. {app} gets a desktop shortcut and opens in its own window.</li>
              </ol>
            )}
          </div>
        </div>
      )}
    </>
  );
}
