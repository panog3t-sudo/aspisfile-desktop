// Consent to sign electronically (certificate addendum §2, 4 Dec 2026). Shown
// once per signer per document, before the first signature pad opens; the
// server records it as the anchored event esign_consent_given and prints it on
// the Certificate of Completion. Wording version must match lib/esign-consent.ts
// on the server — the route refuses any other version.
import { useState } from 'react';
import { fetch } from '@tauri-apps/plugin-http';

declare const __API_BASE__: string;
declare const __APP_VERSION__: string;

export const ESIGN_CONSENT_VERSION = 'esign-consent-v1';
const TITLE = 'Sign electronically?';
const BODY =
  'By continuing you agree to sign this document electronically, and that your signature, verified with your passkey, ' +
  'has the same effect as a signature by hand. Your name, email address, the time and the verification will be recorded ' +
  "in the document's audit trail, which every party receives.";

export function EsignConsentSheet({ fileId, sessionId, onAgreed, onDecline }: {
  fileId: string; sessionId: string;
  onAgreed: (consentedAt: string) => void; onDecline: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const agree = async () => {
    setBusy(true); setError(null);
    try {
      const res = await fetch(`${__API_BASE__}/api/v1/viewer/${fileId}/esign-consent`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-App-Platform': 'desktop' },
        body: JSON.stringify({ session_id: sessionId, consent_version: ESIGN_CONSENT_VERSION, app_version: __APP_VERSION__ }),
      });
      if (!res.ok) { setError('Could not record your agreement. Check your connection and try again.'); return; }
      const j = await res.json().catch(() => ({}));
      onAgreed((j?.consented_at as string | undefined) ?? new Date().toISOString());
    } catch { setError('Could not record your agreement. Check your connection and try again.'); }
    finally { setBusy(false); }
  };
  return (
    <div onClick={busy ? undefined : onDecline} style={{ position: 'fixed', inset: 0, zIndex: 10003, background: 'rgba(4,6,14,.6)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div onClick={e => e.stopPropagation()} role="dialog" aria-labelledby="esign-consent-title"
        style={{ width: 440, maxWidth: 'calc(100vw - 32px)', background: '#10142A', border: '1px solid #2E3760', borderRadius: 14, padding: '20px 22px', color: '#EAEFFB', boxShadow: '0 24px 60px -20px rgba(0,0,0,.7)', fontFamily: "-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif" }}>
        <div id="esign-consent-title" style={{ fontSize: 17, fontWeight: 700, marginBottom: 10 }}>{TITLE}</div>
        <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.5, color: '#C9D2F0' }}>{BODY}</p>
        {error && <div style={{ marginTop: 10, fontSize: 12.5, color: '#F4BF4F' }}>{error}</div>}
        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 18 }}>
          <button onClick={onDecline} disabled={busy} style={{ padding: '10px 14px', borderRadius: 10, border: '1px solid #2E3760', background: 'transparent', color: '#C9D2F0', cursor: 'pointer', fontSize: 13 }}>Not now</button>
          <button onClick={agree} disabled={busy} style={{ padding: '10px 16px', borderRadius: 10, border: 'none', background: '#2E55D4', color: '#fff', cursor: 'pointer', fontSize: 13, fontWeight: 600, opacity: busy ? .7 : 1 }}>{busy ? 'Recording…' : 'Agree and sign'}</button>
        </div>
        <div style={{ marginTop: 10, fontSize: 10.5, color: '#666E96' }}>Wording {ESIGN_CONSENT_VERSION} · recorded in the audit trail</div>
      </div>
    </div>
  );
}
