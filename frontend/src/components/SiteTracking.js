import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';

/**
 * Visitor analytics for salonhub.in: Google Analytics 4 (traffic, sources,
 * pages, sign-ups) and Microsoft Clarity (heatmaps and session recordings).
 *
 * Nothing loads until the visitor accepts the cookie notice (India's DPDP Act
 * asks for consent first). The choice is remembered on the device.
 *
 * Clarity records only the public pages (landing, sign-up, login, guide,
 * privacy). Inside the salon dashboard, the platform console and supplier
 * screens it is stopped, because those show customers' names and phone numbers.
 * Google Analytics counts page views everywhere except the platform console,
 * with the address only (no query string, which can carry tokens).
 */

const GA_ID = process.env.REACT_APP_GA_ID || 'G-R8BLGWGXXD';
const CLARITY_ID = process.env.REACT_APP_CLARITY_ID || 'zqzuu6f35q';
const CONSENT_KEY = 'salonhub_analytics_consent';

const RECORDED_PATHS = [/^\/$/, /^\/login$/, /^\/help\/guide$/, /^\/privacy(-policy)?$/, /^\/data-deletion$/, /^\/salon\/signup$/, /^\/salon\/login$/];
const isRecorded = (path) => RECORDED_PATHS.some((re) => re.test(path));
const isUntracked = (path) => path.startsWith('/platform');

function readConsent() {
  try {
    return window.localStorage.getItem(CONSENT_KEY);
  } catch {
    return null;
  }
}

function saveConsent(value) {
  try {
    window.localStorage.setItem(CONSENT_KEY, value);
  } catch {
    /* private mode: the notice just shows again next visit */
  }
}

let loaded = false;

function loadTrackers() {
  if (loaded || typeof window === 'undefined') return;
  loaded = true;

  if (GA_ID) {
    window.dataLayer = window.dataLayer || [];
    window.gtag = function gtag() {
      window.dataLayer.push(arguments); // eslint-disable-line prefer-rest-params
    };
    window.gtag('js', new Date());
    // Page views are sent by hand on every route change (this is a single-page app).
    window.gtag('config', GA_ID, { send_page_view: false });
    const s = document.createElement('script');
    s.async = true;
    s.src = `https://www.googletagmanager.com/gtag/js?id=${GA_ID}`;
    document.head.appendChild(s);
  }

  if (CLARITY_ID) {
    window.clarity =
      window.clarity ||
      function clarity() {
        (window.clarity.q = window.clarity.q || []).push(arguments); // eslint-disable-line prefer-rest-params
      };
    const s = document.createElement('script');
    s.async = true;
    s.src = `https://www.clarity.ms/tag/${CLARITY_ID}`;
    document.head.appendChild(s);
    window.clarity('consent');
  }
}

/** A conversion or other event, e.g. trackEvent('sign_up', { method: 'salon_form' }). Does nothing without consent. */
export function trackEvent(name, params = {}) {
  if (!loaded || !window.gtag) return;
  window.gtag('event', name, params);
}

export default function SiteTracking() {
  const location = useLocation();
  const [consent, setConsent] = useState(() => readConsent());

  useEffect(() => {
    if (consent === 'granted') loadTrackers();
  }, [consent]);

  useEffect(() => {
    if (consent !== 'granted' || !loaded) return;
    const path = location.pathname;
    if (window.clarity) window.clarity(isRecorded(path) ? 'start' : 'stop');
    if (isUntracked(path) || !window.gtag) return;
    window.gtag('event', 'page_view', {
      page_path: path,
      page_location: `${window.location.origin}${path}`,
      page_title: document.title,
    });
  }, [location.pathname, consent]);

  if (consent) return null;

  const choose = (value) => {
    saveConsent(value);
    setConsent(value);
  };

  return (
    <div
      role="region"
      aria-label="Cookie notice"
      style={{
        position: 'fixed',
        left: 16,
        right: 16,
        bottom: 16,
        zIndex: 2147483000,
        maxWidth: 560,
        margin: '0 auto',
        background: '#1A1712',
        color: '#F5EFE3',
        border: '1px solid rgba(212,175,55,0.35)',
        borderRadius: 14,
        padding: '14px 16px',
        boxShadow: '0 10px 30px rgba(0,0,0,0.35)',
        fontSize: 14,
        lineHeight: 1.45,
      }}
    >
      <p style={{ margin: 0 }}>
        We use cookies to understand how visitors use SalonHub, so we can improve it. No ads, and we never sell your data.{' '}
        <a href="/privacy" style={{ color: '#D4AF37', textDecoration: 'underline' }}>
          Privacy policy
        </a>
      </p>
      <div style={{ display: 'flex', gap: 8, marginTop: 10, justifyContent: 'flex-end' }}>
        <button
          type="button"
          onClick={() => choose('denied')}
          style={{ padding: '8px 14px', borderRadius: 10, border: '1px solid rgba(245,239,227,0.3)', background: 'transparent', color: '#F5EFE3', cursor: 'pointer' }}
        >
          Decline
        </button>
        <button
          type="button"
          onClick={() => choose('granted')}
          style={{ padding: '8px 14px', borderRadius: 10, border: 'none', background: '#D4AF37', color: '#1A1712', fontWeight: 700, cursor: 'pointer' }}
        >
          Accept
        </button>
      </div>
    </div>
  );
}
