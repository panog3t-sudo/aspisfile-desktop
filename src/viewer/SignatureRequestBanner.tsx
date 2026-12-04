// Signature requests (stage 2, 2026-10-21/22) — top banner for state that
// lasts. Same lane as CoViewingBanner. Recipient: outstanding → sent.
// Owner: fields saved → next step. Fixed element, never a hover card.
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif";

export type SignatureBannerState =
  | { kind: "outstanding"; count: number; page: number; drafted: number; onShow: () => void }
  | { kind: "sent"; senderName: string }
  // 4 Dec 2026 (Pano): one place to act — the panel. The saved banner only reports; its old buttons duplicated the panel's.
  | { kind: "saved"; count: number; people: number; onDismiss: () => void }
  | { kind: "requested"; emails: string[]; onDismiss: () => void }
  // Signature completion (Release A): the owner's turn, the owner waiting on
  // recipients, and the completed state (both sides).
  | { kind: "owner_turn"; count: number; page: number; drafted: number; onShow: () => void }
  | { kind: "owner_waiting"; waiting: number }
  | { kind: "owner_signed"; }
  | { kind: "completed"; reference: string | null; at: string | null; isOwner: boolean; onDownload?: () => void; downloading?: boolean };

export function SignatureRequestBanner({ state }: { state: SignatureBannerState }) {
  const bg = state.kind === "outstanding" || state.kind === "owner_turn" ? "#B7791F" : state.kind === "owner_waiting" ? "#2E3760" : "#1B8A57";
  const when = (iso: string | null) => { if (!iso) return ""; try { return new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }); } catch { return ""; } };
  const btn: React.CSSProperties = { fontSize: 11, fontWeight: 600, padding: "4px 12px", borderRadius: 5, border: "none", background: "#fff", color: "#1D1D1D", cursor: "pointer", fontFamily: FONT, flexShrink: 0 };
  const quiet: React.CSSProperties = { ...btn, background: "rgba(255,255,255,0.18)", color: "#fff", border: "0.5px solid rgba(255,255,255,0.35)" };
  return (
    <div style={{ position: "fixed", top: 0, left: 0, right: 0, height: 40, zIndex: 60, background: bg, display: "flex", alignItems: "center", padding: "0 12px", gap: 8, fontFamily: FONT }}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,0.9)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
        {state.kind === "outstanding" || state.kind === "owner_turn" || state.kind === "owner_waiting"
          ? <><path d="M4 16.6l.95-3.5L14.9 3.15a1.9 1.9 0 012.7 2.7L7.6 15.9 4 16.6z" /><path d="M4.4 20.6h13.2" /></>
          : <path d="M20 6L9 17l-5-5" />}
      </svg>
      <span style={{ fontSize: 12, color: "#fff", flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {state.kind === "outstanding" && (state.drafted > 0
          ? <><strong>{state.count} {state.count === 1 ? "place" : "places"} left to sign.</strong> Your signatures are drafts until you press Send.</>
          : <><strong>This document needs your signature.</strong> {state.count} {state.count === 1 ? "place" : "places"} to sign · the first is on page {state.page}</>)}
        {state.kind === "sent" && <><strong>Signed and sent.</strong> {state.senderName} has been notified. You can close the document.</>}
        {state.kind === "saved" && <><strong>{state.count} {state.count === 1 ? "field" : "fields"} saved.</strong> {state.people > 0 ? "Nobody has been asked yet — press Request signatures in the panel when you're ready." : "Nobody is waiting to sign yet — add a recipient on the file's page, then request."}</>}
        {state.kind === "requested" && <><strong>Signatures requested.</strong> {state.emails.length === 1 ? `${state.emails[0]} has` : `${state.emails.length} people have`} been emailed. You can close the document.</>}
        {state.kind === "owner_turn" && (state.drafted > 0
          ? <><strong>Your countersignature is a draft.</strong> Press Send to complete the document.</>
          : <><strong>Everyone has signed. Your countersignature completes the document.</strong> {state.count} {state.count === 1 ? "box" : "boxes"} to sign · the first is on page {state.page}</>)}
        {state.kind === "owner_waiting" && <><strong>Waiting for {state.waiting === 1 ? "1 recipient" : `${state.waiting} recipients`} to sign.</strong> Your countersign box becomes live when they have.</>}
        {state.kind === "owner_signed" && <><strong>Countersigned.</strong> The document is completed and locked; every party is being sent the certificate.</>}
        {state.kind === "completed" && <><strong>Completed by all parties{state.at ? ` on ${when(state.at)}` : ""}.</strong>{state.reference ? ` Reference ${state.reference}.` : ""} {state.onDownload ? "Your executed copy is ready." : state.isOwner ? "The signed PDF with its certificate is on the file page." : "Every party's signature is shown; the sender holds the signed record."}</>}
      </span>
      {state.kind === "completed" && state.onDownload && <button onClick={state.onDownload} disabled={state.downloading} style={btn}>{state.downloading ? "Preparing…" : "Download executed copy (PDF)"}</button>}
      {state.kind === "owner_turn" && <button onClick={state.onShow} style={btn}>Show me</button>}
      {state.kind === "outstanding" && <button onClick={state.onShow} style={btn}>Show me</button>}
      {state.kind === "saved" && <button onClick={state.onDismiss} style={quiet}>OK</button>}
      {state.kind === "requested" && <button onClick={state.onDismiss} style={quiet}>Got it</button>}
    </div>
  );
}
