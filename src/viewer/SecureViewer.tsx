import { useState, useEffect, useRef, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { fetch } from "@tauri-apps/plugin-http";
import { sessionStore } from "../lib/sessionStore";
import { supabase } from "../lib/supabase";
import { getActiveSessionToken } from "../lib/recipient-session";
import { authenticateDesktop, FileInfo, RecipientInfo } from "../lib/desktopAuth";
import {
  sendEvent,
  startPageTracking,
  recordPageView,
  stopPageTracking,
  type AccessMethod,
} from "../lib/audit";
import { TileRenderer } from "./TileRenderer";
import { SignatureRequestBanner } from "./SignatureRequestBanner";
import { SignatureFieldsPanel, OWNER_ASSIGNEE } from "./SignatureFieldsPanel";
import { AuthLoadingScreen } from "../components/AuthLoadingScreen";
import { RevokedScreen } from "../components/RevokedScreen";
import { CaptureBlackoutScreen } from "../components/CaptureBlackoutScreen";
import { isAfsRenderEnabled, primeAfsRender, getHeldStatus, exportAfs, hasStoredAfs, generateSignedOutput, deleteStoredAfs, rememberHeldToken, heldFileIdForToken, type HeldStatus, downloadExecutedCopy, setExecutedCopyRelease } from "../lib/afs-render";
import { translateAccessError, type FriendlyAccessError } from "../lib/access-errors";
import { debugLog } from "../lib/debug-log";
import { LegalOverlay } from "../components/LegalOverlay";
import { LockScreen } from "../components/LockScreen";
import { useLock } from "../contexts/LockContext";
import { StepUpScreen, type StepUpCreds } from "../components/StepUpScreen";
import { SenderApprovalWaitingScreen } from "../components/SenderApprovalWaitingScreen";
import { DelegationScreen } from "../components/DelegationScreen";
import { DownloadModal } from "../components/DownloadModal";
import { FeedbackMenu, type Decision, type DraftComment, type DraftMarkup, type DraftSignature } from "./FeedbackMenu";
import { QAPanel } from "./QAPanel";
import { EsignConsentSheet } from './EsignConsentSheet';
import { SignaturePad, type SignatureData } from "./SignaturePad";
import { Icon } from "../components/Icon";
import { downloadAfsLink, DownloadError, friendlyDownloadError } from "../lib/download";
import { CoViewingBanner }            from "../coviewing/CoViewingBanner";
import { CoViewingRecipient }         from "../coviewing/CoViewingRecipient";
import { PresenterToolbar }           from "../coviewing/PresenterToolbar";
import { PresenterParticipantPanel }  from "../coviewing/PresenterParticipantPanel";
import { StartSessionModal }          from "../coviewing/StartSessionModal";
import { ControllerCursor }           from "../coviewing/ControllerCursor";
import { SessionEndedScreen }         from "../coviewing/SessionEndedScreen";
import { broadcastScroll, broadcastZoom, type ScrollChangePayload } from "../lib/coviewing-realtime";
import type { RealtimeChannel } from "@supabase/supabase-js";

declare const __APP_VERSION__: string;

const IDLE_MS   = 2 * 60 * 1000; // lock after 2 min inactivity
// Phase 1 Day 9 — bumped from 30s to 60s to match mobile and the brief's
// "uniform auth model" guidance. Brief 60s threshold balances "person
// stepped away" detection against legitimate window-switching during
// multi-app workflow. v1.5 and earlier shipped 30s.
const BLUR_MS   = 60 * 1000;

function useLockGuard(enabled: boolean, onLock: () => void) {
  const onLockRef = useRef(onLock);
  onLockRef.current = onLock;

  useEffect(() => {
    if (!enabled) return;

    let idleTimer: number;
    let blurTimer: number;

    const resetIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = window.setTimeout(() => onLockRef.current(), IDLE_MS);
    };
    const handleBlur  = () => { blurTimer = window.setTimeout(() => onLockRef.current(), BLUR_MS); };
    const handleFocus = () => clearTimeout(blurTimer);

    const events = ["mousemove", "mousedown", "keydown", "touchstart", "scroll"] as const;
    events.forEach((e) => document.addEventListener(e, resetIdle, { passive: true }));
    window.addEventListener("blur",  handleBlur);
    window.addEventListener("focus", handleFocus);
    resetIdle();

    return () => {
      clearTimeout(idleTimer);
      clearTimeout(blurTimer);
      events.forEach((e) => document.removeEventListener(e, resetIdle));
      window.removeEventListener("blur",  handleBlur);
      window.removeEventListener("focus", handleFocus);
    };
  }, [enabled]);
}

declare const __API_BASE__: string;

async function getDesktopFingerprint(platform: string): Promise<string> {
  const raw = `${platform}:${screen.width}x${screen.height}:${
    Intl.DateTimeFormat().resolvedOptions().timeZone
  }`;
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

type Props = {
  token: string;
  sig: string | null;
  env: string | null;
  onClose: () => void;
  present?: boolean;                  // deep link wants presenter modal
  placeFields?: boolean;              // deep link wants Signature-fields placement open (signing flow UX, 4 Dec 2026)
  coviewSessionId?: string | null;    // deep link wants auto-join
  // The server rejected our session because THIS device's enrolment is stale
  // (passkey revoked/removed) — App clears the dead session and re-enrols
  // instead of showing a dead-end error. Recipient (non-present) tokens only.
  onSessionInvalid?: () => void;
};

export function SecureViewer({ token, sig, env, onClose, present, placeFields, coviewSessionId, onSessionInvalid }: Props) {
  const [file, setFile]               = useState<FileInfo | null>(null);
  const [recipient, setRecipient]     = useState<RecipientInfo | null>(null);
  const [sessionId, setSessionId]     = useState<string | null>(null);
  // Recipient feedback (Phase 1) — server tells us whether to show "Respond".
  // Additive + flag-gated server-side; false by default → viewer unchanged.
  const [recipientFeedback, setRecipientFeedback] = useState(false);
  // Data-room Q&A — separate from Feedback. Shown only when the doc is in a
  // room AND Q&A is enabled (file.collection_id + file.qa_enabled).
  const [showQA, setShowQA] = useState(false);
  const [qaUnread, setQaUnread] = useState(0);
  // Recipient Feedback menu open state — lifted here because the launcher now
  // lives in the top toolbar (TileRenderer) while the menu is rendered below.
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  useEffect(() => {
    const collectionId = file?.collection_id;
    // Panel owns the count while open (it marks seen); poll only when closed so
    // a deal-team answer lights up the badge live, no manual reopen needed.
    if (!collectionId || !file?.qa_enabled || showQA) { return; }
    let cancelled = false;
    const poll = async () => {
      try {
        const t = getActiveSessionToken();
        const res = await fetch(`${__API_BASE__}/api/v1/rooms/${collectionId}/qa?fileId=${encodeURIComponent(file.id)}`, {
          headers: { "X-App-Platform": "desktop", ...(t ? { Authorization: `Bearer ${t}` } : {}) },
        });
        if (!cancelled && res.ok) { const d = await res.json(); setQaUnread(d.unread ?? 0); }
      } catch { /* best-effort badge */ }
    };
    poll();
    const timer = window.setInterval(poll, 20000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [file?.id, file?.collection_id, file?.qa_enabled, showQA]);
  // Owner review — when the OWNER opens their own file, overlay ALL recipients'
  // pins/strokes, read-only (no menu).
  const [ownerReview, setOwnerReview] = useState(false);
  // ── Signature completion (Release A, Nov 2026) ──
  // `signing` mirrors file.signing and is advanced locally after the owner's
  // Send (the server answers { completed }). ownerSigning = this is the owner's
  // session AND the server says it is the owner's turn AND the document is not
  // yet completed. The owner may then sign ONLY their own boxes; the server
  // enforces all of it again (feedback route) — this is presentation.
  const [signing, setSigning] = useState<FileInfo["signing"] | null>(null);
  useEffect(() => { setSigning(file?.signing ?? null); }, [file?.id, file?.signing]);
  const completedAt = signing?.completed_at ?? null;
  // Review closes at completion (Pano, 24 Nov 2026): once every party has
  // signed, the Review button and every tool behind it leave the viewer.
  // The server refuses the same writes, so an older build is refused too.
  const reviewOpen = recipientFeedback && !completedAt;
  const [ownerSignedBanner, setOwnerSignedBanner] = useState(false);
  const [signError, setSignError] = useState<string | null>(null);
  // A quiet confirmation (saved / sent) in the same lane as signError, green.
  const [signNotice, setSignNotice] = useState<string | null>(null);
  useEffect(() => { if (!signNotice) return; const t = window.setTimeout(() => setSignNotice(null), 9000); return () => window.clearTimeout(t); }, [signNotice]);
  // Draft-then-send feedback. Sent items come from the server; drafts are local
  // (recipient-only, deletable) until "Send". Overlay only.
  const [fbMode, setFbMode] = useState<"none" | "comment" | "draw" | "sign">("none");
  const [drawTool, setDrawTool] = useState<"pen" | "highlight">("pen");
  // Draw/Highlight colour + thickness (1=thin 2=med 3=thick), chosen in the Review menu.
  const [drawColor, setDrawColor] = useState("#5B9BF5");           // blue
  const [drawThickness, setDrawThickness] = useState(2);
  const [highlightColor, setHighlightColor] = useState("#F2C14E"); // yellow
  const [highlightThickness, setHighlightThickness] = useState(2);
  const [sentComments, setSentComments] = useState<Array<{ id: string; page: number; x: number; y: number; body: string; recipient_email?: string }>>([]);
  const [sentMarkups, setSentMarkups] = useState<Array<{ id: string; page: number; points: Array<{ x: number; y: number }>; color?: string | null; thickness?: number | null; recipient_email?: string; kind?: "pen" | "highlight" }>>([]);
  const [sentSignatures, setSentSignatures] = useState<Array<{ id: string; page: number; x: number; y: number; w: number; h: number; style: "drawn" | "typed" | "uploaded"; points?: Array<Array<{ x: number; y: number }>>; typed_name?: string; image_data?: string; recipient_email?: string; field_id?: string | null }>>([]);
  const [draftDecision, setDraftDecision] = useState<{ decision: Decision; note: string } | null>(null);
  const [draftComments, setDraftComments] = useState<DraftComment[]>([]);
  const [draftMarkups, setDraftMarkups] = useState<DraftMarkup[]>([]);
  const [draftSignaturesState, setDraftSignatures] = useState<DraftSignature[]>([]);
  const draftSignatures = draftSignaturesState;
  // w/h/field_id present when the tap was on an owner-placed field (stage 2):
  // the signature is fitted INTO that box and carries the field reference.
  const [pendingSignature, setPendingSignature] = useState<{ page: number; x: number; y: number; w?: number; h?: number; field_id?: string } | null>(null);
  // Consent to sign electronically (certificate addendum §2): asked once per
  // signer per document, before the first pad opens. null = not yet agreed.
  const [esignConsentAt, setEsignConsentAt] = useState<string | null>(null);
  const [consentFor, setConsentFor] = useState<{ page: number; x: number; y: number; w: number; h: number; field_id: string } | null>(null);
  const [pendingComment, setPendingComment] = useState<{ page: number; x: number; y: number } | null>(null);
  const [pendingText, setPendingText] = useState("");
  const [sending, setSending] = useState(false);
  const tempIdRef = useRef(0);
  const [totalPages, setTotalPages]   = useState(0);
  const [legalAccepted, setLegalAccepted] = useState(false);
  const [revoked, setRevoked]         = useState(false);
  const [revokeReason, setRevokeReason] = useState<string | undefined>();
  // Opens & viewing limits (v2.0.4, spec 49ac0c32): from the session-start
  // response. window_ends_at is server-authoritative — the chip only displays.
  const [viewLimits, setViewLimits] = useState<{ max_opens: number | null; opens_used: number; session_view_minutes: number | null; window_ends_at: string | null } | null>(null);
  const [limitSecondsLeft, setLimitSecondsLeft] = useState<number | null>(null);
  const [offline, setOffline]         = useState(false);
  const [error, setError]             = useState<FriendlyAccessError | null>(null);
  const [locked, setLocked]           = useState(false);
  useEffect(() => {
    if (!completedAt) return;
    setFbMode("none"); setFeedbackOpen(false); setPendingComment(null); setPendingSignature(null);
  }, [completedAt]);
  // Dedicated screen-capture tools detected running (OBS/Loom/…). When
  // non-empty, the viewer blacks out + a soft screen_share_detected
  // violation is reported. Reversible — clears when the tool closes.
  const [captureApps, setCaptureApps] = useState<string[]>([]);
  // Brief pause + sender alert when a Print Screen keypress is detected.
  // Phase B (B5) — flagged + additive. When the flag is on, prime the
  // server's render cache from the recipient's .afs before showing tiles;
  // default OFF keeps the durable-S3 tile path unchanged.
  const afsRenderEnabled = isAfsRenderEnabled();
  const [afsPrimed, setAfsPrimed] = useState(false);
  // B+ multi-device (memory `multidevice-recipient-decision`).
  const [sourceExpired, setSourceExpired] = useState(false);
  const [heldStatus,    setHeldStatus]    = useState<HeldStatus | null>(null);
  const [canSend,       setCanSend]       = useState(false);
  const fpRef           = useRef<string>('');
  // Phase 1 Day 9 — pre-approval gate state.
  // pendingApprovalId is set when /mobile/access returns status:
  // 'pending_approval'. mechanism distinguishes which screen handles it:
  //   - 'sender'  → SenderApprovalWaitingScreen (sender must approve via
  //                 dashboard/mobile — recipient just waits, subscribes
  //                 to realtime broadcast)
  //   - null      → StepUpScreen (recipient steps up via OTP/OAuth —
  //                 suspicious-tier coherence path)
  // delegationApprovalId fires when /resolve-otp returns delegation_
  // required — recipient must explicitly confirm cross-device approval.
  const [pendingApprovalId, setPendingApprovalId]       = useState<string | null>(null);
  const [pendingApprovalMechanism, setPendingApprovalMechanism] = useState<'sender' | null>(null);
  const [pendingApprovalExpiresAt, setPendingApprovalExpiresAt] = useState<string | null>(null);
  const [delegationApprovalId, setDelegationApprovalId] = useState<string | null>(null);
  const startedRef                    = useRef(false);

  // ─── Sprint 3 — Unified Tracking: per-session telemetry ──────────
  // accessMethod is currently always 'link' (native app opened via share
  // link). Phase B will pass 'afs_local' when opening a locally-stored
  // .afs file — flip this const at that integration point. page_views_batch
  // only fires for 'afs_local' sessions per Unified Tracking Brief §1.2
  // (link sessions already log every page turn via tile requests).
  // Widened cast keeps TypeScript from narrowing accessMethod down to a
  // literal — which would make the trackPages comparison dead-code and trip
  // TS2367. Phase B B6 Part 1 (2026-06-21): flipped 'link' → 'afs_local' now
  // that the .afs render path is the default (reversible via the kill switch
  // in afs-render.ts). trackPages is therefore active.
  const accessMethod = 'afs_local' as AccessMethod;
  const trackPages = accessMethod === 'afs_local';

  // ─── Sprint 2 — .afs download state machine ─────────────────────
  // Derived from recipient.download_* fields after authenticateDesktop
  // resolves. Owner tokens skip the button entirely via canDownload.
  const [downloadState,      setDownloadState]      = useState<'available' | 'in_progress' | 'confirmed'>('available');
  const [downloadModalOpen,  setDownloadModalOpen]  = useState(false);
  const [downloadError,      setDownloadError]      = useState<string | null>(null);
  const [savedFileName,      setSavedFileName]      = useState<string>('');

  const sessionStartTsRef    = useRef<number>(Date.now());
  const endReasonRef         = useRef<'user_close' | 'revoked' | 'app_close' | 'session_expired'>('user_close');
  const uniquePagesRef       = useRef<Set<number>>(new Set());
  const fileOpenedFiredRef   = useRef(false);
  // "Black screen of doubt" overlay (2026-09-08): covers the mounted
  // TileRenderer until the first tile lands. Safety timeout: if tiles never
  // arrive (render failure underneath), dismiss so the page's own error
  // surface is reachable rather than eternally covered.
  const [firstTileRendered, setFirstTileRendered] = useState(false);
  useEffect(() => {
    if (firstTileRendered) return;
    const tmr = setTimeout(() => setFirstTileRendered(true), 20_000);
    return () => clearTimeout(tmr);
  }, [firstTileRendered]);
  const pendingClientOpenRef = useRef<{ sessionId: string; fingerprint: string; stepUp?: boolean } | null>(null);
  const fireClientFileOpened = useCallback(() => {
    const ctx = pendingClientOpenRef.current;
    if (!ctx || fileOpenedFiredRef.current || !file) return;
    fileOpenedFiredRef.current = true;
    sendEvent({
      event_type:    'file_opened',
      file_id:       file.id,
      session_id:    ctx.sessionId,
      access_method: accessMethod,
      payload:       { device_fingerprint: ctx.fingerprint, ...(ctx.stepUp ? { step_up: true } : {}) },
    }, token).catch(() => {});
    if (trackPages) startPageTracking(ctx.sessionId, file.id, token);
  }, [file, token, accessMethod, trackPages]);
  const sessionEndedFiredRef = useRef(false);

  // Phase 1 Day 9 — applied by StepUpScreen and DelegationScreen
  // after their resolve calls land. Mirrors the post-/mobile/access
  // success block (sessionStore.set → setSessionId → fetch pages →
  // file_opened audit) so a step-up unlock produces the same client
  // state as a clean-tier access.
  const applyStepUpCredentials = useCallback(async (creds: StepUpCreds) => {
    if (!file) return;
    sessionStore.set(creds.session_key, creds.device_share);
    setSessionId(creds.session_id);

    const platform = await invoke<string>("get_platform");
    const fingerprint = await getDesktopFingerprint(platform);

    const pageHeaders: Record<string, string> = {
      "X-App-Platform": "desktop",
      Authorization: `Bearer ${creds.session_key}`,
      "X-Device-Fingerprint": fingerprint,
    };
    if (creds.device_share) pageHeaders["X-Device-Share"] = creds.device_share;

    const pagesRes = await fetch(
      `${__API_BASE__}/api/v1/viewer/${file.id}/pages?session=${creds.session_id}`,
      { headers: pageHeaders }
    );
    if (pagesRes.ok) {
      const pagesData = await pagesRes.json();
      setTotalPages(pagesData.count ?? 1);
    }

    // Truthfulness fix 2026-09-07: stash the client file_opened context; it
    // posts on the FIRST TILE (onFirstTileRendered), never on a session that
    // ends at the guided screen without content.
    if (!fileOpenedFiredRef.current) {
      sessionStartTsRef.current = Date.now();
      pendingClientOpenRef.current = { sessionId: creds.session_id, fingerprint, stepUp: true };
    }
  }, [file, token, accessMethod, trackPages]);

  // Phase 2 — load this recipient's own comments (for the tile pins) from the
  // feedback thread. Refetched after posting a new one.
  const fetchFeedback = useCallback(async () => {
    if (!sessionId || !file) return;
    try {
      const res = await fetch(`${__API_BASE__}/api/v1/viewer/${file.id}/feedback?session=${encodeURIComponent(sessionId)}`,
        { headers: { "X-App-Platform": "desktop" } });
      if (res.ok) {
        const payload = await res.json();
        const entries = payload.entries ?? [];
        setEsignConsentAt((payload.esign_consent_at as string | null | undefined) ?? null);
        setSentComments(entries.filter((e: { kind: string }) => e.kind === "comment")
          .map((e: { id: string; page: number; x: number; y: number; body: string; recipient_email?: string }) => ({ id: e.id, page: e.page, x: e.x, y: e.y, body: e.body, recipient_email: e.recipient_email })));
        setSentMarkups(entries.filter((e: { kind: string }) => e.kind === "markup")
          .map((e: { id: string; page: number; points: Array<{ x: number; y: number }>; color?: string | null; thickness?: number | null; recipient_email?: string; tool?: "pen" | "highlight" }) => ({ id: e.id, page: e.page, points: e.points, color: e.color, thickness: e.thickness, recipient_email: e.recipient_email, kind: e.tool })));
        setSentSignatures(entries.filter((e: { kind: string }) => e.kind === "signature")
          .map((e: { id: string; page: number; x: number; y: number; w: number; h: number; style: "drawn" | "typed" | "uploaded"; points?: Array<Array<{ x: number; y: number }>>; typed_name?: string; image_data?: string; recipient_email?: string; field_id?: string | null }) => ({ id: e.id, page: e.page, x: e.x, y: e.y, w: e.w, h: e.h, style: e.style, points: e.points, typed_name: e.typed_name, image_data: e.image_data, recipient_email: e.recipient_email, field_id: e.field_id ?? null })));
      }
    } catch { /* keep last */ }
  }, [sessionId, file]);

  useEffect(() => { if ((recipientFeedback || ownerReview) && sessionId) fetchFeedback(); }, [recipientFeedback, ownerReview, sessionId, fetchFeedback]);

  // Tap a spot → open the draft-comment compose (adds a LOCAL draft, not sent).
  const onPlaceComment = useCallback((page: number, x: number, y: number) => { setPendingComment({ page, x, y }); setPendingText(""); }, []);
  const addDraftComment = useCallback(() => {
    setPendingComment((pc) => {
      setPendingText((t) => {
        if (pc && t.trim()) setDraftComments((c) => [...c, { tempId: "d" + (++tempIdRef.current), page: pc.page, x: pc.x, y: pc.y, body: t.trim(), at: new Date().toISOString() }]);
        return "";
      });
      return null;
    });
  }, []);
  // A completed stroke → a LOCAL draft markup (not sent).
  const onStrokeComplete = useCallback((page: number, points: Array<{ x: number; y: number }>) => {
    const at = new Date().toISOString();
    if (drawTool === "highlight") {
      const a = points[0], b = points[points.length - 1];
      const pts = [{ x: a.x, y: a.y }, { x: b.x, y: a.y }];   // snap horizontal at start height
      setDraftMarkups((m) => [...m, { tempId: "d" + (++tempIdRef.current), page, points: pts, color: highlightColor, thickness: highlightThickness, kind: "highlight", at }]);
    } else {
      setDraftMarkups((m) => [...m, { tempId: "d" + (++tempIdRef.current), page, points, color: drawColor, thickness: drawThickness, kind: "pen", at }]);
    }
  }, [drawTool, drawColor, drawThickness, highlightColor, highlightThickness]);
  const removeDraftComment = useCallback((id: string) => setDraftComments((c) => c.filter((x) => x.tempId !== id)), []);
  const removeDraftMarkup  = useCallback((id: string) => setDraftMarkups((m) => m.filter((x) => x.tempId !== id)), []);

  // Sign mode: tap a spot → open the pad. The tap point becomes the CENTRE of
  // the signature box; we clamp so the default 0.28×0.09 box stays on the page.
  const SIG_W = 0.28, SIG_H = 0.09;
  const onPlaceSignature = useCallback((page: number, x: number, y: number) => {
    const px = Math.min(1 - SIG_W, Math.max(0, x - SIG_W / 2));
    const py = Math.min(1 - SIG_H, Math.max(0, y - SIG_H / 2));
    setPendingSignature({ page, x: px, y: py });
  }, []);
  // Pad returned a signature → add a LOCAL draft at the pending position.
  const addDraftSignature = useCallback((s: SignatureData) => {
    const ps = pendingSignature;
    if (!ps) return;
    // Uploaded images: size the initial box so the picture isn't heavily
    // letterboxed. Box w/h are page fractions of different dims, so approximate
    // the page's portrait aspect (~0.72 = width/height) to derive h from the
    // image's own aspect. The recipient can still drag the corner to resize.
    const PAGE_ASPECT = 0.72;
    let w = ps.w ?? SIG_W, h = ps.h ?? SIG_H;
    if (!ps.field_id && s.style === "uploaded" && s.aspect && s.aspect > 0) {
      h = Math.min(0.4, Math.max(0.03, (w * PAGE_ASPECT) / s.aspect));
    }
    const y = Math.min(1 - h, ps.y);   // re-clamp in case h grew past the default
    const base = { tempId: "d" + (++tempIdRef.current), page: ps.page, x: ps.x, y, w, h, signer_name: s.signer_name, at: new Date().toISOString(), ...(ps.field_id ? { field_id: ps.field_id } : {}) };
    const draft: DraftSignature = s.style === "drawn"
      ? { ...base, style: "drawn", points: s.points }
      : s.style === "uploaded"
      ? { ...base, style: "uploaded", image_data: s.image_data }
      : { ...base, style: "typed", typed_name: s.typed_name };
    setDraftSignatures((d) => [...d, draft]);
    setPendingSignature(null);
    setFbMode("none");
  }, [pendingSignature]);
  const removeDraftSignature = useCallback((id: string) => setDraftSignatures((d) => d.filter((x) => x.tempId !== id)), []);
  // Reposition/resize a draft signature box (before send).
  const updateDraftSignature = useCallback((id: string, patch: { x?: number; y?: number; w?: number; h?: number }) =>
    setDraftSignatures((d) => d.map((s) => (s.tempId === id ? { ...s, ...patch } : s))), []);

  // ── Signature requests (stage 2, 2026-10-21) — owner-placed fields ──
  // Recipient: fields arrive on the access payload; tapping a ghost box opens
  // the pad and the signature is fitted into the field (no manual placement).
  // Owner: a toolbar button enters placement mode; page clicks add draft
  // fields, saved through the viewer-session owner route.
  type FieldView = NonNullable<FileInfo["signature_fields"]>[number];
  const [fields, setFields] = useState<FieldView[]>([]);
  useEffect(() => { setFields(file?.signature_fields ?? []); }, [file?.id, file?.signature_fields]);
  const canPlaceFields = !!file?.is_owner && file?.signature_fields !== undefined && !completedAt;
  // Deep link &fields=true: open in placement mode once the owner file is known
  // (only when placement is offered; a plain open otherwise). Once per mount.
  const placeFieldsDone = useRef(false);
  useEffect(() => {
    if (placeFields && canPlaceFields && !placeFieldsDone.current) { placeFieldsDone.current = true; setPlacingFields(true); }
  }, [placeFields, canPlaceFields]);
  const completionEnabled = !!file?.is_owner && !!file?.signing;
  const ownerSigning = !!file?.is_owner && !!signing && !signing.completed_at && !!signing.owner_turn;
  const ownerFieldsLeft = ownerSigning ? fields.filter((f) => f.signer_kind === "owner" && f.required && !f.signed).length : 0;
  // "I will countersign" — default ON when completion is offered and the
  // document has no owner box yet; once an owner box exists it reflects that.
  const [countersign, setCountersign] = useState(true);
  useEffect(() => { if (fields.some((f) => f.signer_kind === "owner")) setCountersign(true); }, [fields]);
  // Release B — the sender's release decision (placement panel) and the party's download.
  const [releaseExecutedCopy, setReleaseExecutedCopyState] = useState<boolean>(true);
  useEffect(() => { if (signing?.executed_copy) setReleaseExecutedCopyState(signing.executed_copy.released); }, [signing?.executed_copy?.released]);
  const setReleaseExecutedCopy = useCallback(async (next: boolean) => {
    if (!sessionId || !file) return;
    setReleaseExecutedCopyState(next);
    const ok = await setExecutedCopyRelease({ fileId: file.id, sessionId, release: next });
    if (!ok) { setReleaseExecutedCopyState(!next); setSignError("Could not change the release. Try again."); }
  }, [sessionId, file]);
  const [copyBusy, setCopyBusy] = useState(false);
  const executedCopyAvailable = !!signing?.executed_copy?.available && !!completedAt;
  const onDownloadExecutedCopy = useCallback(async () => {
    if (!sessionId || !file || copyBusy) return;
    setCopyBusy(true); setSignError(null);
    const r = await downloadExecutedCopy({ fileId: file.id, sessionId, fingerprint: fpRef.current, fileName: file.name, reference: signing?.completion_reference ?? null });
    setCopyBusy(false);
    if (r.ok) { setSignNotice(`Executed copy saved · ${r.path.replace(/^\/Users\/[^/]+/, "~")}`); return; }
    if (!r.ok && r.error !== "cancelled") setSignError(r.error === "refused" ? "The executed copy is not available — the sender may have withdrawn the release." : r.error === "write" ? "Could not save the file." : "Couldn't reach AspisFile. Check your connection and try again.");
  }, [sessionId, file, copyBusy, signing?.completion_reference]);
  const [placingFields, setPlacingFields] = useState(false);
  const [fieldDrafts, setFieldDrafts] = useState<Array<{ tempId: string; page: number; x: number; y: number; w: number; h: number; recipient_id: string | null }>>([]);
  const [fieldRecipients, setFieldRecipients] = useState<Array<{ id: string; email: string; outstanding?: number; requested_at?: string | null }>>([]);
  const [requesting, setRequesting] = useState(false);
  const [requestedEmails, setRequestedEmails] = useState<string[] | null>(null);
  const [savingFields, setSavingFields] = useState(false);
  const refreshFields = useCallback(async () => {
    if (!sessionId || !file) return;
    try {
      const res = await fetch(`${__API_BASE__}/api/v1/viewer/${file.id}/signature-fields?session=${encodeURIComponent(sessionId)}`, { headers: { "X-App-Platform": "desktop" } });
      if (!res.ok) return;
      const d = await res.json();
      setFields((d.fields ?? []).map((f: any) => ({ id: f.id, page: f.page, x: f.x, y: f.y, w: f.w, h: f.h, label: f.label, required: f.required, recipient_id: f.recipient_id, recipient_email: f.recipient_email, signed: (f.fills ?? []).length > 0, signed_by: (f.fills ?? []).map((x: any) => x.recipient_email) , signer_kind: f.signer_kind ?? 'recipient', signable: f.signable === true })));
      setFieldRecipients(d.recipients ?? []);
      // Signature completion: the owner route also says whose turn it is now.
      if (d.signing) setSigning(d.signing);
    } catch { /* keep last */ }
  }, [sessionId, file]);
  useEffect(() => { if (placingFields) refreshFields(); }, [placingFields, refreshFields]);
  const onPlaceField = useCallback((page: number, x: number, y: number) => {
    const px = Math.min(1 - SIG_W, Math.max(0, x - SIG_W / 2));
    const py = Math.min(1 - SIG_H, Math.max(0, y - SIG_H / 2));
    setFieldDrafts((d) => [...d, { tempId: "f" + (++tempIdRef.current), page, x: px, y: py, w: SIG_W, h: SIG_H, recipient_id: null }]);
  }, []);
  const updateFieldDraft = useCallback((id: string, patch: { x?: number; y?: number; w?: number; h?: number }) =>
    setFieldDrafts((d) => d.map((f) => (f.tempId === id ? { ...f, ...patch } : f))), []);
  const assignFieldDraft = useCallback((id: string, recipientId: string | null) =>
    setFieldDrafts((d) => d.map((f) => (f.tempId === id ? { ...f, recipient_id: recipientId } : f))), []);
  const removeFieldDraft = useCallback((id: string) => setFieldDrafts((d) => d.filter((f) => f.tempId !== id)), []);
  const saveFields = useCallback(async () => {
    if (!sessionId || !file || !fieldDrafts.length) return;
    setSavingFields(true);
    try {
      const res = await fetch(`${__API_BASE__}/api/v1/viewer/${file.id}/signature-fields`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-App-Platform": "desktop" },
        body: JSON.stringify({ session_id: sessionId, fields: fieldDrafts.map((f) => (f.recipient_id === OWNER_ASSIGNEE
          ? { page: f.page, x: f.x, y: f.y, w: f.w, h: f.h, recipient_id: null, signer_kind: "owner" }
          : { page: f.page, x: f.x, y: f.y, w: f.w, h: f.h, recipient_id: f.recipient_id })) }),
      });
      if (res.ok) { const n = fieldDrafts.length; setFieldDrafts([]); await refreshFields(); setSavedBanner(n); }
    } catch { /* leave drafts in place */ }
    setSavingFields(false);
  }, [sessionId, file, fieldDrafts, refreshFields]);
  // Request signatures from inside the viewer (22 Oct 2026) — same server
  // logic as the dashboard card, through the owner-session route.
  const requestSignatures = useCallback(async () => {
    if (!sessionId || !file) return;
    setRequesting(true);
    try {
      const res = await fetch(`${__API_BASE__}/api/v1/viewer/${file.id}/signature-fields`, {
        method: "PUT", headers: { "Content-Type": "application/json", "X-App-Platform": "desktop" },
        body: JSON.stringify({ session_id: sessionId }),
      });
      const d = await res.json().catch(() => ({}));
      // 4 Dec 2026 (Pano): the request is the end of the job — leave placement, close the panel; the green banner says it was sent.
      if (res.ok) { setRequestedEmails(d.sent ?? []); setSavedBanner(0); setPlacingFields(false); setFieldDrafts([]); await refreshFields(); }
    } catch { /* leave the banner offering the request */ }
    setRequesting(false);
  }, [sessionId, file, refreshFields]);
  const deleteField = useCallback(async (id: string) => {
    if (!sessionId || !file) return;
    try {
      await fetch(`${__API_BASE__}/api/v1/viewer/${file.id}/signature-fields?session=${encodeURIComponent(sessionId)}&field_id=${encodeURIComponent(id)}`, { method: "DELETE", headers: { "X-App-Platform": "desktop" } });
      await refreshFields();
    } catch { /* ignore */ }
  }, [sessionId, file, refreshFields]);
  // Recipient taps a ghost box → the pad opens; the result fills THAT box.
  const onFieldClick = useCallback((f: { id: string; page: number; x: number; y: number; w: number; h: number }) => {
    const target = { page: f.page, x: f.x, y: f.y, w: f.w, h: f.h, field_id: f.id };
    if (!esignConsentAt) { setConsentFor(target); return; }
    setPendingSignature(target);
  }, [esignConsentAt]);
  // The owner may tap ONLY their own box, and only when the server marked it signable.
  const onOwnerFieldClick = useCallback((f: { id: string; page: number; x: number; y: number; w: number; h: number }) => {
    const full = fields.find((x) => x.id === f.id);
    if (!full || full.signer_kind !== "owner" || !full.signable) return;
    const target = { page: f.page, x: f.x, y: f.y, w: f.w, h: f.h, field_id: f.id };
    if (!esignConsentAt) { setConsentFor(target); return; }
    setPendingSignature(target);
  }, [fields, esignConsentAt]);
  // Sent signatures carry field_id → mark those fields signed (no refetch needed).
  useEffect(() => {
    const done = new Set(sentSignatures.map((s) => s.field_id).filter((v): v is string => !!v));
    if (done.size) setFields((prev) => prev.map((f) => (done.has(f.id) && !f.signed ? { ...f, signed: true } : f)));
  }, [sentSignatures]);
  const draftedFieldIds = new Set(draftSignatures.map((s) => s.field_id).filter((v): v is string => !!v));
  const outstandingFields = recipientFeedback ? fields.filter((f) => f.required && !f.signed && !draftedFieldIds.has(f.id))
    : ownerSigning ? fields.filter((f) => f.signer_kind === "owner" && f.required && !f.signed && !draftedFieldIds.has(f.id))
    : [];
  // Prompts (22 Oct 2026): fixed banners/pills, never hover cards.
  const [sentBanner, setSentBanner] = useState(false);
  const [savedBanner, setSavedBanner] = useState<number>(0);
  const fieldsLeftTotal = recipientFeedback ? fields.filter((f) => f.required && !f.signed).length : ownerSigning ? ownerFieldsLeft : 0;
  const [focusField, setFocusField] = useState<{ id: string; page: number; y: number; seq: number } | null>(null);
  const focusSeq = useRef(0);
  const focusOn = useCallback((f: { id: string; page: number; y: number } | undefined) => {
    if (!f) return;
    setFocusField({ id: f.id, page: f.page, y: f.y, seq: ++focusSeq.current });
    setCurrentPage(f.page);
  }, []);
  const showFirstField = useCallback(() => {
    focusOn(outstandingFields.slice().sort((a, b) => a.page - b.page || a.y - b.y)[0]);
  }, [outstandingFields, focusOn]);
  // After a signature lands in a field, move on to the next unsigned one.
  const lastDraftedCount = useRef(0);
  useEffect(() => {
    if (draftedFieldIds.size > lastDraftedCount.current) focusOn(outstandingFields.slice().sort((a, b) => a.page - b.page || a.y - b.y)[0]);
    lastDraftedCount.current = draftedFieldIds.size;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftedFieldIds.size]);

  // Send the whole draft bundle (irreversible). Clears drafts + refetches sent.
  const sendBatch = useCallback(async (override?: { signatures: DraftSignature[] }): Promise<boolean> => {
    if (!sessionId || !file) return false;
    // One-button signing passes the signatures explicitly (the new draft is not
    // in state yet); everything else reads the drafts as before.
    const draftSignatures = override?.signatures ?? draftSignaturesState;
    const hadAnnotations = draftSignatures.length > 0 || draftMarkups.length > 0;
    setSignError(null);
    // Owner countersign (Release A, ⬥5): a fresh local confirmation at the
    // moment of signing — Touch ID / Windows Hello / the account password —
    // mirroring the recipients' passkey-verified Send. Where the machine has no
    // local authenticator (biometric_available false) the owner's present-token
    // session, minted minutes ago by a signed-in owner, is the attribution.
    if (ownerSigning) {
      if (draftSignatures.length === 0 || draftSignatures.some((d) => !d.field_id)) { setSignError("Sign your own box first."); return false; }
      try {
        const available = await invoke<boolean>("biometric_available").catch(() => true);
        if (available) await invoke<void>("authenticate_biometric");
      } catch {
        setSignError("Confirmation was cancelled — nothing was signed.");
        return false;
      }
    }
    setSending(true);
    try {
      const res = await fetch(`${__API_BASE__}/api/v1/viewer/${file.id}/feedback`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-App-Platform": "desktop" },
        body: JSON.stringify(ownerSigning ? {
          session_id: sessionId,
          signatures: draftSignatures.map((s) => ({ page: s.page, x: s.x, y: s.y, w: s.w, h: s.h, style: s.style, points: s.points, typed_name: s.typed_name, image_data: s.image_data, signer_name: s.signer_name, field_id: s.field_id })),
        } : {
          session_id: sessionId,
          decision: draftDecision ? { decision: draftDecision.decision, note: draftDecision.note.trim() || undefined } : undefined,
          comments: draftComments.length ? draftComments.map((c) => ({ page: c.page, x: c.x, y: c.y, body: c.body })) : undefined,
          markups:  draftMarkups.length  ? draftMarkups.map((m) => ({ page: m.page, points: m.points, color: m.color, thickness: m.thickness, kind: m.kind })) : undefined,
          signatures: draftSignatures.length ? draftSignatures.map((s) => ({ page: s.page, x: s.x, y: s.y, w: s.w, h: s.h, style: s.style, points: s.points, typed_name: s.typed_name, image_data: s.image_data, signer_name: s.signer_name, ...(s.field_id ? { field_id: s.field_id } : {}) })) : undefined,
        }),
      });
      setSending(false);
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (ownerSigning) {
          setSignError(body?.error === "NOT_OWNER_TURN" ? "Not every recipient has signed yet — your box becomes live when they have."
            : body?.error === "SIGNING_COMPLETED" ? "This document is already completed." : "Could not sign. Try again.");
          refreshFields().catch(() => {});
        } else if (body?.error === "SIGNING_COMPLETED") {
          // Completed while this session was reviewing: review is closed for
          // everyone. Mark it locally so the banner shows and Review leaves.
          setSignError("This document was completed while you were reviewing. Nothing further can be added.");
          setSigning((prev) => prev ? { ...prev, completed_at: prev.completed_at ?? new Date().toISOString(), owner_turn: false } : prev);
          setDraftDecision(null); setDraftComments([]); setDraftMarkups([]); setDraftSignatures([]);
          fetchFeedback().catch(() => {});
        } else {
          setSignError("Could not send. Try again.");
        }
        return false;
      }
      const sentFieldDrafts = draftSignatures.some((s) => s.field_id);
      const answer = ownerSigning ? await res.json().catch(() => ({})) : null;
      setDraftDecision(null); setDraftComments([]); setDraftMarkups([]); setDraftSignatures([]);
      await fetchFeedback();
      if (ownerSigning) {
        // The owner signed last: the server has locked the document.
        if (answer?.completed) setSigning((prev) => prev ? { ...prev, completed_at: new Date().toISOString(), owner_turn: false } : prev);
        setOwnerSignedBanner(true); window.setTimeout(() => setOwnerSignedBanner(false), 12000);
        refreshFields().catch(() => {});
      } else if (sentFieldDrafts) { setSentBanner(true); window.setTimeout(() => setSentBanner(false), 8000); }
      // Post-cutover: regenerate the owner's stored signed PDF from our local
      // .afs so the download still works after the original ciphertext is
      // purged. Fire-and-forget; no-ops server-side if there are no signatures.
      if (hadAnnotations && afsRenderEnabled) {
        generateSignedOutput({ fileId: file.id, sessionId, fingerprint: fpRef.current }).catch(() => {});
      }
      return true;
    } catch { setSending(false); return false; }
  }, [sessionId, file, draftDecision, draftComments, draftMarkups, draftSignaturesState, fetchFeedback, afsRenderEnabled, ownerSigning, refreshFields]);

  // ── One-button signing (24 Nov 2026) ──
  // When the signature goes INTO a requested box and nothing else is drafted
  // (no decision, comments or markups), the pad's own button sends: on the last
  // outstanding box it signs and sends; with boxes still to go it signs and the
  // viewer moves to the next box, as it already does. The adoption sentence
  // moves into the pad. Free-placed signatures and mixed drafts keep the Review
  // menu, where the send is confirmed with the drafts listed.
  const buildDraftFromPad = useCallback((s: SignatureData): DraftSignature | null => {
    const ps = pendingSignature;
    if (!ps) return null;
    const w = ps.w ?? SIG_W, h = ps.h ?? SIG_H;
    const base = { tempId: "d" + (++tempIdRef.current), page: ps.page, x: ps.x, y: Math.min(1 - h, ps.y), w, h, signer_name: s.signer_name, at: new Date().toISOString(), ...(ps.field_id ? { field_id: ps.field_id } : {}) };
    return s.style === "drawn" ? { ...base, style: "drawn", points: s.points }
      : s.style === "uploaded" ? { ...base, style: "uploaded", image_data: s.image_data }
      : { ...base, style: "typed", typed_name: s.typed_name };
  }, [pendingSignature]);
  const pureSigning = !!pendingSignature?.field_id && !draftDecision && draftComments.length === 0 && draftMarkups.length === 0;
  const boxesAfterThis = pendingSignature?.field_id ? outstandingFields.filter((f) => f.id !== pendingSignature.field_id).length : 0;
  const lastBox = pureSigning && boxesAfterThis === 0;
  const senderFirst = (file?.sender?.full_name || "the sender").split(" ")[0];
  const padPrimaryLabel = !pureSigning ? undefined
    : lastBox ? (ownerSigning ? "Sign and complete the document" : `Sign and send to ${senderFirst}`)
    : `Sign · ${boxesAfterThis} more ${boxesAfterThis === 1 ? "box" : "boxes"}`;
  const padIntent = !pureSigning ? undefined
    : ownerSigning
      ? "By signing you adopt this as your electronic signature on this document, verified with your passkey and timestamped. Pressing the button completes and locks the document for every party; you will confirm with Touch ID, Windows Hello or your password. This cannot be undone."
      : lastBox
        ? `By signing you adopt this as your electronic signature on this document, verified with your passkey and timestamped. Pressing the button sends it to ${senderFirst}. This cannot be undone.`
        : "By signing you adopt this as your electronic signature on this document. Nothing is sent until the last box.";
  const padSubmit = useCallback(async (s: SignatureData): Promise<boolean> => {
    const draft = buildDraftFromPad(s);
    if (!draft) return false;
    const all = [...draftSignatures, draft];
    const ok = await sendBatch({ signatures: all });
    if (ok) { setPendingSignature(null); setFbMode("none"); }
    return ok;
  }, [buildDraftFromPad, draftSignatures, sendBatch]);

  // Co-viewing recipient state
  const [coViewingBanner, setCoViewingBanner] = useState<{
    sessionId:     string;
    presenterName: string;
    currentPage:   number;
    channel:       string;
  } | null>(null);
  const [activeCoViewSessionId, setActiveCoViewSessionId] = useState<string | null>(null);
  const [followingPresenter, setFollowingPresenter] = useState(false);
  const [sessionEnded, setSessionEnded] = useState(false);
  // ISO captured when /join succeeded — drives the recipient's presence
  // joined_at metadata so the presenter's panel can show "viewing for Xm".
  const [coViewingJoinedAt, setCoViewingJoinedAt] = useState<string | null>(null);

  // Co-viewing presenter state
  const [showStartModal, setShowStartModal] = useState(false);
  // Participant panel — open by default whenever a presentation starts.
  // Auto-collapses below 900px window width.
  const [participantPanelOpen, setParticipantPanelOpen] = useState(true);
  const [presenterSession, setPresenterSession] = useState<{
    sessionId: string; channel: string;
    mode: 'synchronized' | 'free'; context: 'standalone' | 'teams' | 'zoom';
    startedAt: string;   // Batch B: the presenter's elapsed counter
  } | null>(null);

  // Zoom level (shared between presenter and recipient). Index into
  // TileRenderer's ZOOM_STEPS — 2 = 100% default. Same shape as
  // currentPage: locally controlled, optionally driven by an external
  // broadcast (recipient receives zoom_change from presenter).
  const [currentZoom, setCurrentZoom] = useState(2);

  // Latest scroll position broadcast received from the presenter. Only
  // populated on the recipient side; passed to TileRenderer as
  // subscribedScroll where it's applied programmatically in follow mode.
  const [subscribedScroll, setSubscribedScroll] = useState<ScrollChangePayload | null>(null);

  // Presenter publishing channel — subscribed for the lifetime of the
  // presenter session so broadcastScroll / broadcastZoom can fire
  // immediately. Send-only (no listeners attached) and `broadcast.self:
  // false` so we don't receive our own publishes back as events.
  const presenterPubChannelRef = useRef<RealtimeChannel | null>(null);
  useEffect(() => {
    if (!presenterSession) return;
    const ch = supabase.channel(presenterSession.channel, {
      config: { broadcast: { self: false } },
    });
    // Sprint 8 Phase 2a — when a recipient has pointer_control, they
    // publish their page changes; the presenter mirrors. Subscribe
    // here on the presenter's own channel so we apply incoming
    // changes without re-rendering the panel.
    ch.on('broadcast', { event: 'controller_page_change' }, ({ payload }: { payload?: { email?: string; page?: number } }) => {
      const p = payload;
      if (!p) return;
      const page = typeof p.page === 'number' ? p.page : null;
      if (page === null) return;
      setCurrentPage(page);
    });
    // Mirror controller scrolls. Recipient with pointer_control
    // broadcasts on 'scroll_change' (same event the presenter would
    // normally publish on); we subscribe so the presenter view
    // follows the controller. Edge case: if presenter ever scrolls
    // themselves while broadcasting, self=false on this channel
    // suppresses the echo, so we won't fight our own publishes.
    ch.on('broadcast', { event: 'scroll_change' }, ({ payload }: { payload?: { v?: number; h?: number } }) => {
      const p = payload;
      if (!p) return;
      const v = typeof p.v === 'number' ? p.v : 0;
      const h = typeof p.h === 'number' ? p.h : 0;
      setSubscribedScroll({ v, h });
    });
    // Phase 2b — controller cursor stream. Out-of-range ratios mean
    // the cursor is off the page; clear the overlay in that case.
    ch.on('broadcast', { event: 'controller_cursor' }, ({ payload }: { payload?: { email?: string; page?: number; xRatio?: number; yRatio?: number } }) => {
      const p = payload;
      if (!p) return;
      const email   = p.email?.toLowerCase() ?? null;
      const page    = typeof p.page === 'number' ? p.page : null;
      const xRatio  = typeof p.xRatio === 'number' ? p.xRatio : null;
      const yRatio  = typeof p.yRatio === 'number' ? p.yRatio : null;
      if (!email || page === null || xRatio === null || yRatio === null) return;
      if (xRatio < 0 || xRatio > 1 || yRatio < 0 || yRatio > 1) {
        setControllerCursor(null);
        return;
      }
      setControllerCursor({ email, page, xRatio, yRatio, at: Date.now() });
    });
    // Track who currently holds pointer_control so the "Controlled by"
    // chip can render. Server-side mutex guarantees only one
    // recipient at a time, so we can clobber on each event without a
    // stack of holders.
    ch.on('broadcast', { event: 'permission_changed' }, ({ payload }: { payload?: { email?: string; type?: string; granted?: boolean } }) => {
      const p = payload;
      if (!p || p.type !== 'pointer_control') return;
      const email = p.email?.toLowerCase() ?? null;
      if (p.granted && email) {
        setCurrentControllerEmail(email);
      } else if (!p.granted && email) {
        setCurrentControllerEmail(prev => (prev === email ? null : prev));
        // Clear any lingering cursor from the now-revoked controller
        setControllerCursor(prev => prev?.email === email ? null : prev);
      }
    });
    ch.subscribe();
    presenterPubChannelRef.current = ch;
    return () => {
      presenterPubChannelRef.current = null;
      supabase.removeChannel(ch);
    };
  }, [presenterSession?.channel]); // eslint-disable-line react-hooks/exhaustive-deps

  // Step 10d — lifted from TileRenderer so the presenter toolbar / recipient
  // page sync can read and control it.
  const [currentPage, setCurrentPage] = useState(1);
  // Step 10d — channel returned by /co-viewing/join, used by CoViewingRecipient.
  const [coViewingChannel, setCoViewingChannel] = useState<string | null>(null);
  // Sprint 8 — per-participant permissions. Initial values come from
  // /co-viewing/<id>/join; live updates from broadcasts arrive inside
  // CoViewingRecipient itself and bubble up via callbacks below.
  const [freeScrollGranted,     setFreeScrollGranted]     = useState(false);
  const [pointerControlGranted, setPointerControlGranted] = useState(false);
  // Presenter side: which recipient is currently driving the doc
  // (Phase 2a pointer-control). null when no one is. Drives the
  // "Controlled by <email>" chip in PresenterToolbar.
  const [currentControllerEmail, setCurrentControllerEmail] = useState<string | null>(null);
  // Phase 2b — latest cursor position from the controller, scoped to
  // the page they were on. Cleared on revoke or after 500ms idle.
  const [controllerCursor, setControllerCursor] = useState<{
    page: number; xRatio: number; yRatio: number; email: string; at: number;
  } | null>(null);
  // Symmetric — latest cursor position from the presenter, surfaced
  // to the recipient when in Follow mode. Same render component
  // (ControllerCursor); same auto-decay rules. Populated by the
  // CoViewingRecipient via onRemoteCursor; CoViewingRecipient itself
  // gates on followingRef so this only fills while we're following.
  const [remoteCursor, setRemoteCursor] = useState<{
    page: number; xRatio: number; yRatio: number; email: string; at: number;
  } | null>(null);

  const canPresent = file?.is_owner === true;

  const isViewing = !!(sessionId && totalPages > 0 && !locked);
  // Only arm the per-file idle/blur re-lock when the machine has a LOCAL
  // authenticator to re-unlock with. On a Windows PC with no Windows Hello,
  // re-locking would force a browser+phone QR round-trip on every idle timeout
  // (reported 2026-07-22) — the same reason the app-level idle lock is disabled
  // there (LockContext). Default true so macOS (which always has Touch ID /
  // password) is unaffected while the async check resolves.
  const [localAuthAvailable, setLocalAuthAvailable] = useState(true);
  useEffect(() => {
    invoke<boolean>("biometric_available")
      .then(setLocalAuthAvailable)
      .catch(() => setLocalAuthAvailable(true));
  }, []);
  // autolockEnabled gates the per-file idle lock below — turning "Lock when
  // idle" off in the menu must actually stop it (was missing → the doc still
  // idle-locked even with the toggle off). Live via the context's listener.
  const { setViewingActive, autolockEnabled } = useLock();
  useLockGuard(isViewing && localAuthAvailable && autolockEnabled, useCallback(() => setLocked(true), []));

  // Tell the app-level lock to stand down while this viewer is mounted — the
  // per-file useLockGuard above owns the idle lock here. Without this, both
  // the app-level idle lock and this one fired at the same timeout, stacking
  // two lock screens (the second bailed on the biometric mutex, forcing a
  // second unlock click after Touch ID — trace 2026-07-22).
  useEffect(() => {
    setViewingActive(true);
    return () => setViewingActive(false);
  }, [setViewingActive]);

  // ─── Sprint 2 — derive initial download state from recipient fields ─
  // recipient comes from authenticateDesktop. Stale in-progress lock
  // (older than 1h) means an aborted prior session — treat as available.
  useEffect(() => {
    // Download is a benign client-side link-container write since
    // v1.7.20 (no S3 ciphertext, no server confirm, no grace-period
    // side effects). The historical download_confirmed_at /
    // download_in_progress flags were set by the old runDownload flow
    // and would lock the button forever for any recipient who'd
    // downloaded a file in an earlier version. Always start available.
    if (!recipient) return;
    setDownloadState('available');
  }, [recipient]);

  // Effective gate for showing the download button. The button is also
  // hidden for the duration of any joined co-viewing session so that
  // recipients can't exfiltrate the file mid-presentation. The
  // hide-during-co-view rule applies in both follow mode and free roam
  // — the presenter is actively sharing throughout the session.
  const canDownload = !!file
    && !file.is_owner
    && file.allow_download
    && !!recipient
    && recipient.recipient_allow_download
    && !activeCoViewSessionId;

  async function handleDownload() {
    if (!file) return;
    setDownloadState('in_progress');
    setDownloadError(null);
    try {
      await downloadAfsLink({
        token,
        sig,
        env,
        fileName:   file.name,
        senderName: file.sender?.full_name ?? file.sender?.email ?? null,
      });
      // 2026-11-11 — tell the server. This save is built entirely on the
      // client (no fetch in downloadAfsLink), so until now a recipient could
      // press Download and the sender's file page would never learn it: the
      // "downloaded" count read 0 for five months. Same shape as the
      // afs_exported post in handleSendToDevice: fire-and-forget, content-free,
      // never on the cancel path (downloadAfsLink throws USER_CANCELLED before
      // this line), and the save never depends on it — sendEvent drops silently
      // without a token and discards any 4xx. `kind: 'link'` because what was
      // written is the v1 link container, not the sealed document.
      void sendEvent({
        event_type:    'afs_saved',
        file_id:       file.id,
        session_id:    sessionId ?? undefined,
        access_method: accessMethod,
        payload:       { method: 'save_dialog', kind: 'link' },
      }, token);
      setSavedFileName(file.name + '.afs');
      setDownloadState('confirmed');
      setDownloadModalOpen(true);
    } catch (e) {
      const err = e instanceof DownloadError ? e : new DownloadError('UNKNOWN', String(e));
      setDownloadState('available');
      if (err.code === 'USER_CANCELLED') { /* silent — user closed dialog */ }
      else                                 setDownloadError(friendlyDownloadError(err.code));
    }
  }

  // Step 1: fetch file + recipient info (no auth required)
  useEffect(() => {
    authenticateDesktop(token, sig, env)
      .then(({ file: f, recipient: r }) => {
        setFile(f);
        setRecipient(r);
        if (r.legal_accepted) setLegalAccepted(true);
      })
      .catch((e: Error) => {
        // Clensys 3.5 — revoked (or deleted) since we last held it: drop the
        // local copy now; this answer carries no file id, so use the one
        // remembered at hold time.
        if (e.message === 'Access revoked' || e.message === 'File unavailable') {
          const heldId = heldFileIdForToken(token);
          if (heldId) void deleteStoredAfs(heldId);
        }
        setError(translateAccessError(e.message));
      });
  }, [token, sig, env]);

  // Step 2: start session after legal acceptance — uses mobile/desktop token-auth route
  useEffect(() => {
    if (!legalAccepted || !file || startedRef.current) return;
    startedRef.current = true;

    (async () => {
      const platform = await invoke<string>("get_platform");
      const fingerprint = await getDesktopFingerprint(platform);

      // Phase A+ Stage 7 (2026-05-29): the server REQUIRES a passkey
      // session token Bearer for non-owner /mobile/access calls and
      // returns BINDING_REQUIRED 403 without one. App.tsx's openLink()
      // gate prevents this case from reaching here by routing
      // un-enrolled link arrivals to SignInScreen first. The
      // error-handling block below catches BINDING_REQUIRED defensively
      // so an expired session (8h TTL) surfaces a useful message.
      const sessionToken = getActiveSessionToken();

      // 15s timeout so a stalled /mobile/access surfaces as an error
      // instead of an infinite "Authenticating…" spinner. Real calls
      // complete in well under a second; anything past 15s is the
      // server being unreachable or genuinely stuck.
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15_000);

      const doStart = (forceMove: boolean) => fetch(`${__API_BASE__}/api/v1/mobile/access/${token}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-App-Platform": "desktop",
          "X-Desktop-OS": platform,
          // 2026-09-29: the server writes the single truthful file_opened row at
          // session grant and reads the app version from this header; audit.ts
          // already sends it on event posts, the session-start call did not.
          "X-App-Version": __APP_VERSION__,
          "User-Agent": navigator.userAgent,
          ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
        },
        body: JSON.stringify({ sig, env, deviceFingerprint: fingerprint, ...(forceMove ? { forceMove: true } : {}) }),
        signal: controller.signal,
      });

      let res: Response;
      try {
        res = await doStart(false);
        // 409 ALREADY_OPEN — first-opener-wins: a DIFFERENT device of this
        // recipient is actively viewing. We do NOT force-move (that would
        // steal the session); we surface the "close the other viewer first"
        // message below. Same-device close→reopen never 409s — the server
        // recognises the fingerprint and lets this device take over.
      } catch (err: any) {
        clearTimeout(timeoutId);
        if (err?.name === 'AbortError') {
          setError(translateAccessError('TIMEOUT'));
        } else {
          setError(translateAccessError(err?.message ?? 'Network error'));
        }
        return;
      }
      clearTimeout(timeoutId);

      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        // Self-heal (2026-07-31): if the server says this device's enrolment is
        // stale — the passkey behind our session was revoked/removed
        // (ENROLMENT_INVALID) or the session token is no longer valid
        // (INVALID_SESSION_TOKEN) — don't dead-end on an error screen. Hand back
        // to App to clear the stale session and re-enrol. Recipient tokens only:
        // owner/present tokens skip binding, and RECIPIENT_MISMATCH (a genuine
        // wrong account) deliberately stays on the error/switch path.
        const code = body.error;
        if (!present && onSessionInvalid && (code === 'ENROLMENT_INVALID' || code === 'INVALID_SESSION_TOKEN')) {
          onSessionInvalid();
          return;
        }
        // Opens & viewing limits: the server's 410 carries the true story
        // ("maximum 3 times the sender allowed") — render it verbatim instead
        // of the canned one-time copy (Pano's E2E finding, 2026-09-03).
        if (body.code === 'opens_exhausted') {
          setError({ title: 'Open limit reached', body: String(body.error || 'You have used all the opens the sender allowed.'), code: 'opens_exhausted' });
          return;
        }
        // Clensys 3.5 — revoked/deleted at session start: drop the held copy.
        if (body.error === 'Access revoked' || body.error === 'File unavailable') void deleteStoredAfs(file.id);
        // Translate the raw server code into a friendly title + body
        // here so RevokedScreen just renders the pre-built shape.
        setError(translateAccessError(body.error || `Session start failed (${res.status})`));
        return;
      }

      const data = await res.json();

      if (data.view_limits) setViewLimits(data.view_limits);

      // Suspicious-tier pre-approval gate (Brief §4) — recipient must
      // step up via OTP. StepUpScreen overlay calls /request-otp +
      // /resolve-otp with Bearer; on success it'll deliver session
      // credentials and we re-mount this step via startedRef reset.
      if (data.status === "pending_approval") {
        setPendingApprovalId(data.approval_id);
        setPendingApprovalMechanism(data.mechanism === 'sender' ? 'sender' : null);
        setPendingApprovalExpiresAt(data.expires_at ?? null);
        startedRef.current = false;
        return;
      }

      sessionStore.set(data.session_key, data.device_share ?? null);
      setSessionId(data.session_id);
      setRecipientFeedback(data.recipient_feedback === true);
      setOwnerReview(data.owner_review === true);

      // Fetch page count
      const pageHeaders: Record<string, string> = {
        "X-App-Platform": "desktop",
        Authorization: `Bearer ${data.session_key}`,
        "X-Device-Fingerprint": fingerprint,
      };
      if (data.device_share) pageHeaders["X-Device-Share"] = data.device_share;

      // Fetch page count. RETRY + SURFACE: /pages races the render-prime
      // (/supply) effect. If /pages wins it takes the cache-miss self-decrypt
      // path, which can transiently fail — and the old `if (pagesRes.ok)`
      // SILENTLY swallowed failures, leaving totalPages=0 → an infinite
      // "Authenticating…" spinner. Retry so /supply has time to prime the
      // cache (the retry then hits it); if it still fails, surface the real
      // reason instead of hanging.
      let pagesOk = false;
      let lastPagesErr = 'RENDER_FAILED';
      for (let attempt = 0; attempt < 4; attempt++) {
        const pagesRes = await fetch(
          `${__API_BASE__}/api/v1/viewer/${file.id}/pages?session=${data.session_id}`,
          { headers: pageHeaders }
        );
        if (pagesRes.ok) {
          const pagesData = await pagesRes.json();
          setTotalPages(pagesData.count ?? 1);
          pagesOk = true;
          break;
        }
        lastPagesErr = ((await pagesRes.json().catch(() => ({}))) as any)?.error || `PAGES_${pagesRes.status}`;
        if (attempt < 3) await new Promise((r) => setTimeout(r, 700));
      }
      if (!pagesOk) {
        setError(translateAccessError(lastPagesErr));
        return;
      }

      // ─── Sprint 3 — file_opened audit event ──────────────────────
      // Fires once per viewer mount, after the session key has been
      // issued AND page count fetched (i.e., the viewer is genuinely
      // ready to render). Idempotent via fileOpenedFiredRef.
      // Truthfulness fix 2026-09-07 — see the twin comment above: the audit
      // event + page tracking now start on the FIRST TILE, not on metadata.
      if (!fileOpenedFiredRef.current) {
        sessionStartTsRef.current = Date.now();
        const deviceFingerprint = await getDesktopFingerprint(platform);
        pendingClientOpenRef.current = { sessionId: data.session_id, fingerprint: deviceFingerprint };
      }
    })().catch((e: Error) => setError(translateAccessError(e.message)));
  }, [legalAccepted, file, token, sig, env]);

  // Viewing-window countdown (display only; the server enforces via
  // expires_at on tiles + heartbeat). At zero we end locally for a snappy
  // "Viewing time ended" instead of waiting up to a heartbeat interval.
  useEffect(() => {
    if (!viewLimits?.window_ends_at) return;
    const end = new Date(viewLimits.window_ends_at).getTime();
    const tick = () => {
      const left = Math.max(0, Math.round((end - Date.now()) / 1000));
      setLimitSecondsLeft(left);
      if (left <= 0) {
        sessionStore.clear();
        endReasonRef.current = 'session_expired';
        setRevokeReason('view_time_ended');
        setRevoked(true);
      }
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [viewLimits?.window_ends_at]);

  // Sprint 3 — track unique pages seen for session_ended.pages_viewed_count.
  // recordPageView only fires when trackPages is true (Phase B); the Set
  // accumulates regardless because last_page_seen / pages_viewed_count
  // remain useful even when page_views_batch is dormant.
  useEffect(() => {
    if (!sessionId) return;
    uniquePagesRef.current.add(currentPage);
    if (trackPages) recordPageView(currentPage);
  }, [currentPage, sessionId, trackPages]);

  // ── Heartbeat — liveness + authorization revalidation ──
  // Fires every 15s while sessionId is set. Reacts to server response:
  //   - 'active'         → bump online state, clear any miss counter
  //   - anything else    → permanent dark RevokedScreen + clear
  //                        sessionStore (in-memory session key)
  //   - network failure  → after 2 consecutive misses (~30s offline)
  //                        flip to OfflineScreen overlay. Key is NOT
  //                        cleared so reconnect restores rendering
  //                        without re-auth.
  // Enforces the no-offline-viewing rule: recipient who pulls the
  // network cable sees a dark screen within ~30s, and the sender's
  // revoke takes effect within ~15s.
  const missCountRef = useRef(0);
  const OFFLINE_AFTER_MISSES = 2;
  useEffect(() => {
    if (!sessionId || !file || revoked) return;
    let cancelled = false;
    const beat = async () => {
      try {
        const res = await fetch(
          `${__API_BASE__}/api/v1/viewer/${file.id}/heartbeat`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-App-Platform': 'desktop' },
            body: JSON.stringify({ session_id: sessionId }),
          }
        );
        if (cancelled) return;
        if (!res.ok) {
          missCountRef.current += 1;
          if (missCountRef.current >= OFFLINE_AFTER_MISSES) setOffline(true);
          return;
        }
        const body = await res.json().catch(() => ({ status: 'active' as const }));
        if (cancelled) return;
        if (body.status === 'active') {
          missCountRef.current = 0;
          if (offline) setOffline(false);
          return;
        }
        // Revocation/expiry — DARK PERMANENTLY + clear in-memory key.
        sessionStore.clear();
        endReasonRef.current = 'revoked';
        setRevokeReason(body.reason ?? body.status);
        setRevoked(true);
        // Clensys 3.5 — a genuine revoke (file or recipient) also removes the
        // held .afs. Session TTL expiry and an unknown session do NOT: the
        // copy is still legitimately the recipient's.
        if (body.status === 'file_revoked' || body.status === 'recipient_revoked') void deleteStoredAfs(file.id);
      } catch {
        if (cancelled) return;
        missCountRef.current += 1;
        if (missCountRef.current >= OFFLINE_AFTER_MISSES) setOffline(true);
      }
    };
    beat();
    const timer = window.setInterval(beat, 15_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [sessionId, file, revoked, offline]);

  // Ends the session on a CONFIRMED capture, mirroring the mobile viewer's
  // handleSecurityEvent: destroy the in-memory session key, report the
  // violation, then tell the recipient why. Guarded by a ref so the poll and
  // the PrintScreen handler can't both fire it. The key is cleared before the
  // network call — tiles must be dead even if the POST never lands.
  const captureEndedRef = useRef(false);
  const endSessionOnCapture = useCallback((
    violationType: 'screenshot' | 'recording_detected',
    metadata: Record<string, unknown>,
  ) => {
    if (captureEndedRef.current) return;
    captureEndedRef.current = true;
    sessionStore.clear();
    if (file && sessionId) {
      fetch(`${__API_BASE__}/api/v1/viewer/${file.id}/violation`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-App-Platform': 'desktop' },
        body: JSON.stringify({ session_id: sessionId, violation_type: violationType, metadata }),
      }).catch(() => {});
    }
    setRevokeReason('capture_detected');
    setRevoked(true);
  }, [file, sessionId]);

  // Screen-capture process detection. While viewing, poll the native
  // process scan. On the transition into "detected", report a
  // soft screen_share_detected violation (server records + alerts the
  // sender at Notable tier; it never strikes/revokes). The blackout
  // itself is driven by captureApps in the render guard below, and
  // reverses automatically when the tool closes.
  useEffect(() => {
    if (!isViewing || !sessionId || !file) return;
    let cancelled = false;
    let wasDetected = false;
    const poll = async () => {
      let scan: { apps: string[]; definite: string[] };
      try {
        scan = await invoke<{ apps: string[]; definite: string[] }>('detect_capture_processes');
      } catch {
        return; // command unavailable (older shell) — fail open, don't blackout
      }
      if (cancelled) return;
      const { apps, definite } = scan;

      // Definite tier — the OS's own capture UI is on screen, so a capture is
      // being taken right now. Treat it exactly as the mobile viewer treats an
      // iOS screenshot/recording callback: end the session. This is the only
      // signal desktop gets for Win+Shift+S and the Windows 11 PrtSc remap,
      // both of which the OS swallows before the WebView sees a key event.
      if (definite.length > 0) {
        endSessionOnCapture('screenshot', { apps: definite, source: 'os_capture_ui' });
        return;
      }

      setCaptureApps(apps);
      const detected = apps.length > 0;
      if (detected && !wasDetected) {
        fetch(`${__API_BASE__}/api/v1/viewer/${file.id}/violation`, {
          method: 'POST',
          // X-App-Platform so the server treats this as a native client and
          // skips the browser IP/UA re-check (the native viewer uses two HTTP
          // stacks with different UAs — see the violation route). Every other
          // desktop call already sends this; this one was missing it.
          headers: { 'Content-Type': 'application/json', 'X-App-Platform': 'desktop' },
          body: JSON.stringify({
            session_id: sessionId,
            violation_type: 'screen_share_detected',
            metadata: { apps },
          }),
        }).catch(() => {});
      }
      wasDetected = detected;
    };
    poll();
    // 3s, not 7s: the OS capture UI is only on screen for a few seconds, so a
    // slow poll misses the very event we most need to catch.
    const timer = window.setInterval(poll, 3_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [isViewing, sessionId, file, endSessionOnCapture]);

  // Print Screen detection. contentProtected already blanks the viewer in any
  // capture, but a one-off PrtSc leaves no running process for the poll above
  // to catch. Catch the key itself: clear the clipboard copy the OS just made,
  // then end the session — same treatment as the OS capture UI, because a
  // PrintScreen keypress over an open document is an unambiguous capture.
  //
  // Windows 11 caveat: the OS remaps PrtSc to Snipping Tool by DEFAULT and
  // swallows the keypress, so this handler never fires there. That path is
  // covered by the definite tier of the process poll above (SnippingTool /
  // ScreenSketch), which is why both mechanisms exist.
  useEffect(() => {
    if (!isViewing || !sessionId || !file) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'PrintScreen' && e.code !== 'PrintScreen') return;
      try { navigator.clipboard.writeText(''); } catch { /* best-effort */ }
      endSessionOnCapture('screenshot', { key: 'PrintScreen' });
    };
    window.addEventListener('keyup', onKey);
    return () => window.removeEventListener('keyup', onKey);
  }, [isViewing, sessionId, file, endSessionOnCapture]);

  // Phase B (B5) — prime the server-transient render from the recipient's
  // .afs when the flag is on. Fetch + re-supply once per session; on success
  // /tile renders from the primed cache, on failure we fall back to durable
  // S3 (so a prime error never blocks viewing). Flag OFF → skip entirely.
  useEffect(() => {
    if (!afsRenderEnabled || !sessionId || !file || afsPrimed) return;
    let cancelled = false;
    (async () => {
      const platform = /Mac/i.test(navigator.userAgent) ? 'macOS' : 'Windows';
      let fp = '';
      try { fp = await getDesktopFingerprint(platform); } catch { /* best-effort */ }
      fpRef.current = fp;
      const res = await primeAfsRender({ fileId: file.id, sessionId, fingerprint: fp });
      if (cancelled) return;
      if (!res.ok) {
        console.warn('[afs-render] prime failed (falling back to durable S3):', res.error);
        // B+ — no local copy AND the server window elapsed (no durable
        // backstop post-cutover). Fetch device context for the guided message.
        if (res.reason === 'source_expired') {
          const hs = await getHeldStatus(file.id, sessionId, fp);
          if (!cancelled) { setHeldStatus(hs); setSourceExpired(true); }
        }
      }
      // B+ — device context for the Send button + exit-save prompt (best-effort).
      try {
        const [held, hs] = await Promise.all([hasStoredAfs(file.id), getHeldStatus(file.id, sessionId, fp)]);
        if (!cancelled) { setCanSend(held); setHeldStatus(prev => prev ?? hs); }
        if (held) rememberHeldToken(token, file.id);
      } catch { /* button/prompt just won't show */ }
      if (!cancelled) setAfsPrimed(true);
    })();
    return () => { cancelled = true; };
  }, [afsRenderEnabled, sessionId, file, afsPrimed]);

  // B+ — export the held .afs to another of the recipient's devices. Surfaced
  // as an always-visible toolbar button (the desktop viewer closes via the OS
  // window, so there's no in-app close to hang an exit-prompt on — the button
  // lets the recipient send a copy at any time).
  const handleSendToDevice = useCallback(async () => {
    if (!file) return;
    const ok = await exportAfs(file.id, file.name);
    // Clensys 3.1 — a completed export is evidence on the file timeline
    // (`afs_exported`, anchored like every other event). A cancelled save
    // dialog records nothing. Content-free payload.
    if (ok) {
      void sendEvent({
        event_type:    'afs_exported',
        file_id:       file.id,
        session_id:    sessionId ?? undefined,
        access_method: accessMethod,
        payload:       { method: 'save_dialog' },
      }, token);
    }
  }, [file, sessionId, token]);

  // Sprint 3 — session_ended audit event. Fires once on unmount. The
  // endReasonRef is mutated by the paths that lead to teardown —
  // revocation listener sets 'revoked'; default is 'user_close' (close
  // button or nav). 'app_close' would be wired via a Tauri close event
  // listener — deferred to a follow-up since Tauri's window close
  // sequence already destroys this component (cleanup runs naturally).
  useEffect(() => {
    if (!sessionId || !file) return;
    return () => {
      if (sessionEndedFiredRef.current) return;
      sessionEndedFiredRef.current = true;
      // Doc-X removed in v1.8.18; window close is the only close path
      // now. Clear the in-memory session key here so it doesn't
      // outlive the viewer (matching what the doc-X used to do).
      sessionStore.clear();
      const finalSessionId = sessionId;
      const finalFileId    = file.id;
      const lastPage       = currentPage;
      const uniqueCount    = uniquePagesRef.current.size;
      const duration       = Math.floor((Date.now() - sessionStartTsRef.current) / 1000);
      const reason         = endReasonRef.current;

      (async () => {
        if (trackPages) await stopPageTracking(finalSessionId, finalFileId);
        await sendEvent({
          event_type:    'session_ended',
          file_id:       finalFileId,
          session_id:    finalSessionId,
          access_method: accessMethod,
          payload: {
            duration_seconds:   duration,
            pages_viewed_count: uniqueCount,
            last_page_seen:     lastPage,
            end_reason:         reason,
          },
        }, token);
        // Tell the server the viewer is closed so the viewer_session
        // row gets marked terminated immediately. Without this, the
        // row stays status='active' until cron sweep (~5 min) and the
        // presenter's PresenterParticipantPanel keeps showing this
        // viewer as live because Supabase Realtime presence
        // occasionally lingers past unsubscribe.
        await fetch(`${__API_BASE__}/api/v1/viewer/${finalFileId}/close`, {
          method:  'POST',
          headers: { 'Content-Type': 'application/json' },
          body:    JSON.stringify({ session_id: finalSessionId }),
        }).catch(() => {});
      })().catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, file?.id]);

  // Realtime revocation listener
  useEffect(() => {
    if (!sessionId || !file) return;

    const channel = supabase
      .channel(`file-${file.id}`)
      .on("broadcast", { event: "revocation" }, (payload: { payload?: { reason?: string; recipient_id?: string | null } }) => {
        // The channel is per FILE and the server sends one message per revoked
        // RECIPIENT. Until 8 Dec 2026 any message blanked every viewer open on
        // the file ("Access revoked" on a recipient who was not revoked — seen in
        // testing). The heartbeat is authoritative, so confirm with it first:
        // 'active' means the message was about someone else → ignore. Any other
        // answer, or no answer at all, → dark, exactly as before.
        void (async () => {
          let status: string = 'unknown';
          let reason: string | undefined = payload.payload?.reason;
          try {
            const res = await fetch(`${__API_BASE__}/api/v1/viewer/${file.id}/heartbeat`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-App-Platform': 'desktop' },
              body: JSON.stringify({ session_id: sessionId }),
            });
            if (res.ok) {
              const body = await res.json().catch(() => ({}));
              status = body.status ?? 'unknown';
              if (status !== 'active') reason = body.reason ?? body.status ?? reason;
            }
          } catch { /* no answer: fail safe below */ }
          if (status === 'active') return;
          setRevokeReason(reason);
          endReasonRef.current = 'revoked';
          setRevoked(true);
          sessionStore.clear();
          void deleteStoredAfs(file.id);   // Clensys 3.5
        })();
      })
      .subscribe();

    return () => { supabase.removeChannel(channel); };
  }, [sessionId, file]);

  // Co-viewing recipient subscription — email-based channel because desktop has
  // no Supabase auth → no user.id. Server broadcasts to both user-id and email
  // channels (app/api/v1/co-viewing/start/route.ts).
  useEffect(() => {
    if (!recipient?.email || !file?.id) return;

    const channel = supabase
      .channel(`notifications-${recipient.email}`)
      .on('broadcast', { event: 'co_viewing_started' }, ({ payload }: { payload: any }) => {
        if (payload.file_id !== file.id) return;
        setCoViewingBanner({
          sessionId:     payload.session_id,
          presenterName: payload.presenter_name,
          currentPage:   payload.current_page,
          channel:       payload.channel,
        });
      })
      .on('broadcast', { event: 'co_viewing_ended' }, ({ payload }: { payload: any }) => {
        if (payload.session_id !== activeCoViewSessionId) return;
        setActiveCoViewSessionId(null);
        setCoViewingBanner(null);
        setSessionEnded(true);
      })
      .subscribe();

    return () => { supabase.removeChannel(channel); };
  }, [recipient?.email, file?.id, activeCoViewSessionId]);

  // Auto-open presenter modal when arriving from a "Present this file" deep
  // link — ONCE. It used to re-fire whenever presenterSession went back to
  // null, i.e. the moment the presenter pressed Stop, so the prompt reappeared
  // on top of the document (Pano, 8 Oct 2026). Stopping now closes the
  // viewer (see onStop); a new presentation starts from the dashboard.
  const presentPromptedRef = useRef(false);
  useEffect(() => {
    if (present && canPresent && !presenterSession && !presentPromptedRef.current) {
      presentPromptedRef.current = true;
      setShowStartModal(true);
    }
  }, [present, canPresent, presenterSession]);

  // Auto-join when arriving from a co-viewing session deep link
  useEffect(() => {
    debugLog('coview', 'SV auto-join effect', {
      coviewSessionId: coviewSessionId?.slice(0,8) ?? null,
      hasRecipient: !!recipient,
      hasFile: !!file,
      sessionId: sessionId?.slice(0,8) ?? null,
      activeCoViewSessionId: activeCoViewSessionId?.slice(0,8) ?? null,
    });
    if (!coviewSessionId) return;
    if (!recipient || !file || !sessionId) return;
    if (activeCoViewSessionId) return;
    debugLog('coview', 'SV → joinCoViewingSession');
    joinCoViewingSession(coviewSessionId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coviewSessionId, recipient, file, sessionId, activeCoViewSessionId]);

  // Phase 2 — recipient publishes its current page to the server so the
  // presenter's participant list shows each viewer's actual page. Only
  // active when joined to a co-viewing session as a recipient (not the
  // presenter — they're the source of truth for the synchronized page).
  useEffect(() => {
    if (!activeCoViewSessionId) return;
    if (presenterSession) return; // skip on presenter side
    fetch(`${__API_BASE__}/api/v1/co-viewing/${activeCoViewSessionId}/my-page`, {
      method: 'POST',
      headers: {
        'Content-Type':   'application/json',
        'X-App-Platform': 'desktop',
        'X-Access-Token': token,
      },
      body: JSON.stringify({ page: currentPage }),
    }).catch(() => {});
  }, [activeCoViewSessionId, presenterSession, currentPage, token]);

  async function joinCoViewingSession(sessId: string) {
    debugLog('coview', 'join start', { sessId: sessId.slice(0,8) });
    try {
      const res = await fetch(`${__API_BASE__}/api/v1/co-viewing/${sessId}/join`, {
        method: 'POST',
        headers: {
          'Content-Type':   'application/json',
          'X-App-Platform': 'desktop',
          'X-Access-Token': token,
        },
      });

      debugLog('coview', 'join response', { status: res.status });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        debugLog('coview', 'join failed', { body: body.slice(0, 200) });
        setCoViewingBanner(null);
        return;
      }

      const data = await res.json();
      setActiveCoViewSessionId(sessId);
      setCoViewingChannel(data.channel ?? null);
      setFollowingPresenter(true);
      setCoViewingBanner(null);
      setCoViewingJoinedAt(new Date().toISOString());
      setFreeScrollGranted(!!data.free_scroll_granted);
      setPointerControlGranted(!!data.pointer_control_granted);
      if (typeof data.current_page === 'number') setCurrentPage(data.current_page);
    } catch {
      setCoViewingBanner(null);
    }
  }

  // Open the participant panel whenever a presentation starts. Auto-
  // collapse on narrow windows so the document isn't squeezed.
  useEffect(() => {
    if (!presenterSession) return;
    setParticipantPanelOpen(window.innerWidth >= 900);
  }, [!!presenterSession]); // eslint-disable-line react-hooks/exhaustive-deps

  // One-way auto-collapse: cross below 900px → close the panel. Crossing
  // back up doesn't auto-open — presenter can toggle if they want.
  useEffect(() => {
    const onResize = () => {
      if (window.innerWidth < 900) {
        setParticipantPanelOpen(open => (open ? false : open));
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Broadcast presenter's current page to recipients on EVERY page
  // change — not just clicks on PresenterToolbar's arrow buttons.
  // Previously the broadcast was wired into PresenterToolbar.changePage,
  // which meant the TileRenderer's bottom Prev/Next buttons updated
  // local state but never reached recipients (silent sync gap).
  // This effect fires whenever currentPage changes while a presenter
  // session is active in synchronized mode — covers any page-change
  // path that updates state.
  const lastBroadcastPageRef = useRef<number | null>(null);
  useEffect(() => {
    if (!presenterSession || presenterSession.mode !== 'synchronized') return;
    if (lastBroadcastPageRef.current === currentPage) return;
    lastBroadcastPageRef.current = currentPage;
    fetch(`${__API_BASE__}/api/v1/co-viewing/${presenterSession.sessionId}/page`, {
      method: 'POST',
      headers: {
        'Content-Type':   'application/json',
        'X-App-Platform': 'desktop',
        'X-Access-Token': token,
      },
      body: JSON.stringify({ page: currentPage }),
    }).catch(() => {});
  }, [currentPage, presenterSession?.sessionId, presenterSession?.mode, token]);

  // Broadcast presenter's current zoom whenever it changes. Recipients
  // in follow mode receive zoom_change and update their own zoomIndex
  // via the targetZoom prop, so visual size stays in sync.
  const lastBroadcastZoomRef = useRef<number | null>(null);
  useEffect(() => {
    if (!presenterSession || presenterSession.mode !== 'synchronized') return;
    const ch = presenterPubChannelRef.current;
    if (!ch) return;
    if (lastBroadcastZoomRef.current === currentZoom) return;
    lastBroadcastZoomRef.current = currentZoom;
    broadcastZoom(ch, { zoomIndex: currentZoom });
  }, [currentZoom, presenterSession?.sessionId, presenterSession?.mode]);

  // Scroll-publish callback for TileRenderer — fires (throttled inside
  // Phase 2b — cursor auto-decay. Idle the overlay 500ms after the
  // last received broadcast so a stuck cursor doesn't linger forever
  // if the controller's network drops mid-stream.
  useEffect(() => {
    if (!controllerCursor) return;
    const remaining = 500 - (Date.now() - controllerCursor.at);
    if (remaining <= 0) { setControllerCursor(null); return; }
    const t = window.setTimeout(() => {
      setControllerCursor(prev => prev && Date.now() - prev.at >= 500 ? null : prev);
    }, remaining);
    return () => window.clearTimeout(t);
  }, [controllerCursor]);

  // Same auto-decay for the recipient-side remote cursor.
  useEffect(() => {
    if (!remoteCursor) return;
    const remaining = 500 - (Date.now() - remoteCursor.at);
    if (remaining <= 0) { setRemoteCursor(null); return; }
    const t = window.setTimeout(() => {
      setRemoteCursor(prev => prev && Date.now() - prev.at >= 500 ? null : prev);
    }, remaining);
    return () => window.clearTimeout(t);
  }, [remoteCursor]);

  // Drop any cursor on screen as soon as we leave follow mode (e.g.
  // user clicks "Request free scroll" or grabs pointer control). The
  // CoViewingRecipient broadcast listener also filters incoming
  // cursors when not following, but anything already in state needs
  // to be cleared here.
  useEffect(() => {
    if (!followingPresenter) setRemoteCursor(null);
  }, [followingPresenter]);

  // TileRenderer) when the presenter scrolls, OR when a recipient
  // holding pointer_control scrolls. The presenter side has its own
  // channel (presenterPubChannelRef); the recipient side uses the
  // already-mounted CoViewingRecipient channel looked up by topic.
  // Same broadcast event in both cases so every party in follow mode
  // mirrors whoever is currently driving.
  const handlePublishScroll = useCallback((s: { v: number; h: number }) => {
    const presCh = presenterPubChannelRef.current;
    if (presCh) {
      broadcastScroll(presCh, s);
      return;
    }
    if (pointerControlGranted && coViewingChannel) {
      const ch = supabase.getChannels().find(c => c.topic === `realtime:${coViewingChannel}`);
      if (ch) broadcastScroll(ch, s);
    }
  }, [pointerControlGranted, coViewingChannel]);

  // Cursor publish for whoever's currently driving:
  //  - Phase 2b: recipient with pointer_control publishes on the
  //    coview channel
  //  - "Presenter cursor always visible": presenter publishes on
  //    the presenter channel so recipients can render the overlay
  // Same broadcast event in both directions; receivers render
  // whichever email shows up in the payload.
  const handlePublishCursor = useCallback((c: { page: number; xRatio: number; yRatio: number }) => {
    if (!recipient) return;
    const presCh = presenterPubChannelRef.current;
    if (presCh) {
      presCh.send({
        type:    'broadcast',
        event:   'controller_cursor',
        payload: { email: recipient.email, page: c.page, xRatio: c.xRatio, yRatio: c.yRatio },
      }).catch(() => {});
      return;
    }
    if (pointerControlGranted && coViewingChannel) {
      const ch = supabase.getChannels().find(c2 => c2.topic === `realtime:${coViewingChannel}`);
      if (ch) ch.send({
        type:    'broadcast',
        event:   'controller_cursor',
        payload: { email: recipient.email, page: c.page, xRatio: c.xRatio, yRatio: c.yRatio },
      }).catch(() => {});
    }
  }, [pointerControlGranted, coViewingChannel, recipient]);

  if (revoked) {
    // Capture-ended sessions get their own copy: say what happened, and say
    // plainly that the capture itself is blank — the recipient should not be
    // left thinking they successfully took a copy of the document.
    if (revokeReason === 'capture_detected') {
      return <RevokedScreen friendly={{
        title: 'Viewing ended — screen capture detected',
        body: 'A screenshot or screen recording was detected while this document was open, so the session was ended and the sender has been notified. The capture itself is blank — it contains no document content.',
        code: 'capture_detected',
      }} />;
    }
    // Time-limited sessions get honest, specific copy — never "contact the
    // sender if this is an error" for a deliberate limit.
    if (viewLimits?.session_view_minutes && (revokeReason === 'view_time_ended' || revokeReason === 'expired')) {
      const maxO = viewLimits.max_opens;
      const remaining = maxO !== null ? Math.max(0, maxO - viewLimits.opens_used) : null;
      const opensLine = remaining === null
        ? 'You can open it again any time.'
        : remaining > 0
          ? `You have ${remaining} more open${remaining === 1 ? '' : 's'} — you can open it again now.`
          : 'That was the last allowed open.';
      return <RevokedScreen friendly={{
        title: 'Viewing time ended',
        body: `This viewing was limited to ${viewLimits.session_view_minutes} minute${viewLimits.session_view_minutes === 1 ? '' : 's'} by the sender. ${opensLine}`,
        code: 'view_time_ended',
      }} />;
    }
    return <RevokedScreen reason={revokeReason} />;
  }
  if (error)                          return <RevokedScreen friendly={error} />;
  if (!file || !recipient)            return <AuthLoadingScreen label="Verifying your access…" />;
  if (sourceExpired) {
    // B+ guided purged-link message. Device labels come from the session-gated
    // held-status endpoint (never shown without a valid session).
    const others = (heldStatus?.devices ?? []).map(d => d.label).filter(Boolean);
    const heldElsewhere = !!heldStatus?.held_by_recipient && others.length > 0;
    const where = others.length > 1 ? `one of your other devices (${others.join(', ')})` : others[0];
    const senderName = file.sender?.full_name ?? file.sender?.email ?? 'the sender';
    return (
      <div style={{
        position: 'fixed', inset: 0, background: '#000', zIndex: 10000,
        display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: 32,
        fontFamily: "-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif",
      }}>
        <p style={{ color: '#fff', fontSize: 18, fontWeight: 600, margin: '0 0 10px', textAlign: 'center' }}>
          {heldElsewhere ? 'Open it from your other device' : 'This file is no longer available here'}
        </p>
        <p style={{ color: '#94A3B8', fontSize: 14, lineHeight: 1.5, textAlign: 'center', maxWidth: 480, margin: '0 0 24px' }}>
          {heldElsewhere
            ? `For your security, AspisFile no longer keeps this file on its servers. You saved it on ${where} — open it there, then send a copy to this device.`
            : `For your security, AspisFile no longer keeps this file on its servers, and you don't have a saved copy on this device. Ask ${senderName} to re-send it.`}
        </p>
        <button onClick={onClose} style={{
          height: 38, padding: '0 28px', borderRadius: 10, border: 'none',
          background: '#1E293B', color: '#fff', fontSize: 15, fontWeight: 600, cursor: 'pointer',
        }}>Done</button>
      </div>
    );
  }
  if (!legalAccepted)                 return <LegalOverlay file={file} onAccept={() => setLegalAccepted(true)} />;
  // Offline overlay — solid black with reconnect copy. session_key is
  // NOT cleared (only on actual revocation) so when heartbeat comes
  // back active, the existing rendered tiles are still painted under
  // the overlay and we can dismiss without re-auth.
  if (offline) {
    return (
      <div style={{
        position: 'fixed', inset: 0, background: '#000',
        display: 'flex', flexDirection: 'column',
        alignItems: 'center', justifyContent: 'center',
        padding: 32, zIndex: 10000,
        fontFamily: "-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif",
      }}>
        <p style={{ color: '#fff', fontSize: 18, fontWeight: 600, margin: '0 0 8px', textAlign: 'center' }}>
          Reconnecting…
        </p>
        <p style={{ color: '#94A3B8', fontSize: 14, lineHeight: 1.5, textAlign: 'center', maxWidth: 480 }}>
          AspisFile keeps your document protected by re-checking access every few seconds.
          Restore your network connection to keep reading.
        </p>
      </div>
    );
  }
  // Sender-approval pending — show the waiting screen INSTEAD of the
  // generic AuthLoadingScreen spinner. The bottom-of-tree overlay was
  // unreachable because the AuthLoadingScreen early-return below
  // would fire first (sessionId is null while waiting for approval).
  // Subscribes to the realtime broadcast; on approve, applyStepUp-
  // Credentials hydrates the session and we drop back to normal render.
  if (pendingApprovalId && pendingApprovalMechanism === 'sender' && !delegationApprovalId) {
    return (
      <SenderApprovalWaitingScreen
        approvalId={pendingApprovalId}
        fileName={file.name}
        senderName={file.sender?.full_name ?? file.sender?.email ?? 'The sender'}
        expiresAt={pendingApprovalExpiresAt}
        onApproved={(creds: StepUpCreds) => {
          applyStepUpCredentials(creds);
          setPendingApprovalId(null);
          setPendingApprovalMechanism(null);
          setPendingApprovalExpiresAt(null);
        }}
        onCancel={() => {
          setPendingApprovalId(null);
          setPendingApprovalMechanism(null);
          setPendingApprovalExpiresAt(null);
          onClose();
        }}
      />
    );
  }
  if (!sessionId || totalPages === 0) return <AuthLoadingScreen label="Verifying your access…" sublabel="Your identity and this document's keys are being checked." />;

  // B5 flag on → wait for the .afs prime before rendering, so tiles come
  // from the re-supplied ciphertext rather than durable S3. (No-op when off.)
  if (afsRenderEnabled && !afsPrimed) return <AuthLoadingScreen label="Unlocking document…" />;

  // Screen-capture tool running → black out (unmounts the TileRenderer so
  // tiles stop rendering). Reverses when the poll above clears captureApps.
  if (captureApps.length > 0) return <CaptureBlackoutScreen apps={captureApps} />;


  // Signature banners live in a FIXED 40px lane at the top (same lane as the
  // co-viewing banner). Before completion they were transient; the Completed
  // banner is permanent, and a fixed lane over the toolbar hides zoom, page
  // navigation, Review and Download for the whole session (found 23 Nov 2026
  // on the first production run). So, exactly as the PresenterToolbar does
  // with its 44px, push the viewer row down by the banner's height while one
  // is showing. Mirrors the render conditions below, nothing else.
  const signatureBannerShown = !locked && !coViewingBanner && !!(
    completedAt || ownerSignedBanner
    || (ownerSigning && (outstandingFields.length > 0 || draftedFieldIds.size > 0))
    || (completionEnabled && signing?.countersign_required && !signing.recipients_done && fields.some((f) => f.signer_kind === "owner") && !placingFields)
    || sentBanner || (outstandingFields.length > 0 && !ownerSigning) || requestedEmails || (savedBanner > 0 && canPlaceFields)
  );

  return (
    <>
      {/* Opens & viewing limits chip (v2.0.4): server-authoritative window,
          display-only countdown. Red under 30s. Sits below the TileRenderer
          toolbar, centered, never intercepts clicks. */}
      {viewLimits && (viewLimits.session_view_minutes !== null || viewLimits.max_opens !== null) && (
        <div style={{
          position: 'fixed', top: presenterSession ? 96 : 52, left: '50%', transform: 'translateX(-50%)',
          zIndex: 60, pointerEvents: 'none', display: 'flex', gap: 8,
        }}>
          {viewLimits.max_opens !== null && (
            <span style={{
              fontFamily: "ui-monospace,Menlo,monospace", fontSize: 11, letterSpacing: '0.03em',
              background: 'rgba(255,255,255,0.10)', border: '0.5px solid rgba(255,255,255,0.18)',
              borderRadius: 20, padding: '3px 10px', color: '#CBD5E1', whiteSpace: 'nowrap',
            }}>
              Open <b style={{ color: '#fff' }}>{Math.min(viewLimits.opens_used, viewLimits.max_opens)} of {viewLimits.max_opens}</b>
            </span>
          )}
          {viewLimits.session_view_minutes !== null && limitSecondsLeft !== null && (
            <span style={{
              fontFamily: "ui-monospace,Menlo,monospace", fontSize: 11, letterSpacing: '0.03em',
              background: limitSecondsLeft <= 30 ? 'rgba(203,61,46,0.30)' : 'rgba(255,255,255,0.10)',
              border: `0.5px solid ${limitSecondsLeft <= 30 ? 'rgba(203,61,46,0.55)' : 'rgba(255,255,255,0.18)'}`,
              borderRadius: 20, padding: '3px 10px', color: limitSecondsLeft <= 30 ? '#FECACA' : '#CBD5E1', whiteSpace: 'nowrap',
            }}>
              <Icon name="timer" size={11} strokeWidth={2} style={{ verticalAlign: -1.5 }} /> <b style={{ color: '#fff' }}>{Math.floor(limitSecondsLeft / 60)}:{String(limitSecondsLeft % 60).padStart(2, '0')}</b> left
            </span>
          )}
        </div>
      )}
      {!locked && !coViewingBanner && (
        completedAt ? <SignatureRequestBanner state={{ kind: "completed", reference: signing?.completion_reference ?? null, at: completedAt, isOwner: !!file.is_owner, ...(executedCopyAvailable ? { onDownload: onDownloadExecutedCopy, downloading: copyBusy } : {}) }} />
        : ownerSignedBanner ? <SignatureRequestBanner state={{ kind: "owner_signed" }} />
        : ownerSigning && outstandingFields.length > 0 ? <SignatureRequestBanner state={{ kind: "owner_turn", count: outstandingFields.length, page: Math.min(...outstandingFields.map((f) => f.page)), drafted: draftedFieldIds.size, onShow: showFirstField }} />
        : ownerSigning && draftedFieldIds.size > 0 ? <SignatureRequestBanner state={{ kind: "owner_turn", count: 0, page: 1, drafted: draftedFieldIds.size, onShow: showFirstField }} />
        : completionEnabled && signing?.countersign_required && !signing.recipients_done && fields.some((f) => f.signer_kind === "owner") && !placingFields ? <SignatureRequestBanner state={{ kind: "owner_waiting", waiting: fieldRecipients.filter((r) => (r.outstanding ?? 0) > 0).length || 1 }} />
        : sentBanner ? <SignatureRequestBanner state={{ kind: "sent", senderName: file.sender?.full_name || "The sender" }} />
        : outstandingFields.length > 0 && !ownerSigning ? <SignatureRequestBanner state={{ kind: "outstanding", count: outstandingFields.length, page: Math.min(...outstandingFields.map((f) => f.page)), drafted: draftedFieldIds.size, onShow: showFirstField }} />
        : requestedEmails ? <SignatureRequestBanner state={{ kind: "requested", emails: requestedEmails, onDismiss: () => setRequestedEmails(null) }} />
        : savedBanner > 0 && canPlaceFields ? <SignatureRequestBanner state={{ kind: "saved", count: savedBanner, people: fieldRecipients.filter((r) => (r.outstanding ?? 0) > 0).length, onDismiss: () => setSavedBanner(0) }} />
        : null
      )}
      {/* Draft pill (recipient): a field signature sits in its box, not yet sent. */}
      {(reviewOpen || ownerSigning) && draftedFieldIds.size > 0 && fbMode === "none" && !feedbackOpen && !locked && (
        <div style={{ position: "fixed", bottom: 18, left: "50%", transform: "translateX(-50%)", zIndex: 998, display: "flex", alignItems: "center", gap: 12,
          background: "#141830", border: "1px solid #2E3760", borderRadius: 999, padding: "8px 8px 8px 16px", boxShadow: "0 8px 22px rgba(0,0,0,.45)", fontFamily: "-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif", whiteSpace: "nowrap" }}>
          <span style={{ color: "#9098BC", fontSize: 12.5 }}>
            <b style={{ color: "#EAEFFB", fontWeight: 600 }}>{draftedFieldIds.size === 1 ? "Signature placed as a draft." : `${draftedFieldIds.size} signatures placed as drafts.`}</b>{" "}
            {outstandingFields.length > 0 ? `Sign the other ${outstandingFields.length} ${outstandingFields.length === 1 ? "box" : "boxes"}, then press Send.` : "Press Send to finish."}
          </span>
          <button onClick={() => setFeedbackOpen(true)} style={{ background: "#2E55D4", color: "#fff", border: "none", borderRadius: 999, padding: "7px 15px", fontSize: 12.5, fontWeight: 640, cursor: "pointer" }}>
            {outstandingFields.length > 0 ? "Send now" : "Send"}
          </button>
        </div>
      )}
      {coViewingBanner && !canPresent && !presenterSession && (
        <CoViewingBanner
          presenterName={coViewingBanner.presenterName}
          currentPage={coViewingBanner.currentPage}
          onFollow={() => joinCoViewingSession(coViewingBanner.sessionId)}
          onDismiss={() => setCoViewingBanner(null)}
        />
      )}

      {/* Flex row: document on the left, participant panel on the right
          (presenter only, when toggled open). The panel pushes the
          document width instead of overlaying it.
          When the presenter session is active, the PresenterToolbar
          (fixed, 44px) overlays the top — push this row down by 44px
          and shrink its height to compensate so the TileRenderer
          toolbar (close, lock, zoom) and the panel header sit BELOW
          the PresenterToolbar instead of being hidden behind it. */}
      <div style={{
        display:    'flex',
        height:     presenterSession ? 'calc(100vh - 44px)' : signatureBannerShown ? 'calc(100vh - 40px)' : '100vh',
        marginTop:  presenterSession ? 44 : signatureBannerShown ? 40 : 0,
      }}>
        <div style={{ flex: 1, minWidth: 0, position: 'relative' }}>
          {/* Phase 2b — controller cursor overlay. Renders nothing
              when no controller is active or the cursor's page
              differs from the rendered page. Position is fixed
              relative to the tile image via querySelector, so the
              overlay survives presenter scroll/zoom of the area. */}
          {presenterSession && currentControllerEmail && controllerCursor && (
            <ControllerCursor
              email={controllerCursor.email}
              page={controllerCursor.page}
              xRatio={controllerCursor.xRatio}
              yRatio={controllerCursor.yRatio}
              currentPage={currentPage}
            />
          )}
          {/* Symmetric overlay for the recipient: shows the
              presenter's cursor while we're following them. The
              underlying state is only populated by CoViewingRecipient
              when followingRef.current is true, but we double-check
              followingPresenter here so a stale frame can't render
              after the user leaves follow mode. */}
          {activeCoViewSessionId && followingPresenter && remoteCursor && (
            <ControllerCursor
              email={remoteCursor.email}
              page={remoteCursor.page}
              xRatio={remoteCursor.xRatio}
              yRatio={remoteCursor.yRatio}
              currentPage={currentPage}
            />
          )}
          <TileRenderer
            onFirstTileRendered={() => { setFirstTileRendered(true); fireClientFileOpened(); }}
            accessToken={token}
            accessMethod={accessMethod}
            sessionId={sessionId}
            fileId={file.id}
            file={file}
            totalPages={totalPages}
            onLock={() => setLocked(true)}
            targetPage={currentPage}
            onCurrentPageChange={setCurrentPage}
            targetZoom={currentZoom}
            onCurrentZoomChange={setCurrentZoom}
            commentMode={fbMode === "comment"}
            comments={[...sentComments, ...draftComments.map((d) => ({ id: d.tempId, page: d.page, x: d.x, y: d.y, body: d.body, draft: true }))]}
            draftPin={pendingComment}
            onPlaceComment={reviewOpen ? onPlaceComment : undefined}
            drawMode={fbMode === "draw"}
            drawColor={drawTool === "highlight" ? highlightColor : drawColor}
            drawThickness={drawTool === "highlight" ? highlightThickness : drawThickness}
            drawTool={drawTool}
            markups={[...sentMarkups, ...draftMarkups.map((d) => ({ id: d.tempId, page: d.page, points: d.points, color: d.color, thickness: d.thickness, draft: true, kind: d.kind }))]}
            onStrokeComplete={reviewOpen ? onStrokeComplete : undefined}
            signMode={fbMode === "sign"}
            onPlaceSignature={reviewOpen ? onPlaceSignature : undefined}   // the owner never free-places: boxes only
            signatures={[...sentSignatures, ...draftSignatures.map((d) => ({ id: d.tempId, page: d.page, x: d.x, y: d.y, w: d.w, h: d.h, style: d.style, points: d.points, typed_name: d.typed_name, image_data: d.image_data, draft: true, fixed: !!d.field_id }))]}
            onUpdateSignature={reviewOpen || ownerSigning ? updateDraftSignature : undefined}
            // Signature requests (stage 2): ghost boxes for recipients (their own
            // fields, minus the ones they have drafted), every field + drafts for
            // the owner in placement mode.
            fields={[
              ...fields.filter((f) => !draftedFieldIds.has(f.id)).map((f) => ({
                id: f.id, page: f.page, x: f.x, y: f.y, w: f.w, h: f.h,
                label: f.signer_kind === "owner" ? (file.is_owner ? (f.signable ? "Your turn — tap to countersign" : completedAt ? null : "Your countersign box") : "Sender countersigns") : (f.label ?? null),
                signed: f.signed,
                assignee: file.is_owner && f.signer_kind !== "owner" ? (f.recipient_email ?? "anyone") : undefined,
                // Not clickable: a recipient's box in an owner session, the owner's box before its turn, anything after completion.
                muted: !!completedAt || (file.is_owner && (f.signer_kind !== "owner" || !f.signable)),
              })),
              ...fieldDrafts.map((d) => ({ id: d.tempId, page: d.page, x: d.x, y: d.y, w: d.w, h: d.h, label: null, signed: false, draft: true, assignee: d.recipient_id === OWNER_ASSIGNEE ? "me" : (fieldRecipients.find((r) => r.id === d.recipient_id)?.email ?? "anyone") })),
            ]}
            fieldMode={placingFields}
            focusField={focusField}
            onPlaceField={placingFields ? onPlaceField : undefined}
            onUpdateField={placingFields ? updateFieldDraft : undefined}
            onFieldClick={recipientFeedback && !placingFields && !completedAt ? onFieldClick : ownerSigning && !placingFields ? onOwnerFieldClick : undefined}
            onPlaceFields={canPlaceFields && !presenterSession ? () => setPlacingFields((v) => !v) : undefined}
            fieldCount={fields.length}
            // Owner-only entry point for co-viewing. Hidden while a
            // presenter session is already active (PresenterToolbar
            // takes over in the top overlay).
            onPresent={canPresent && !presenterSession ? () => setShowStartModal(true) : undefined}
            // Lock manual scroll + zoom when any of these are true:
            //  - Recipient is following the presenter (existing behaviour)
            //  - Presenter has handed control to a recipient (Phase 2a:
            //    presenter mirrors the controller; if presenter could
            //    also scroll, the two would fight)
            followMode={
              (!!activeCoViewSessionId && followingPresenter)
              || (!!presenterSession && !!currentControllerEmail)
            }
            // Publish scroll when this client is currently driving:
            //  - presenterSession   → presenter publishes (default)
            //  - pointerControlGranted → recipient with control publishes
            onPublishScroll={
              (presenterSession || pointerControlGranted) ? handlePublishScroll : undefined
            }
            // Cursor publish: presenter shares their cursor with all
            // recipients by default; recipient with pointer_control
            // shares theirs back. Each side renders the other's cursor
            // via the ControllerCursor overlay.
            onPublishCursor={
              (presenterSession || pointerControlGranted) ? handlePublishCursor : undefined
            }
            // Apply scroll programmatically when we're not driving:
            //  - recipient + following → mirror presenter
            //  - presenter + controlled → mirror controller
            subscribedScroll={
              (activeCoViewSessionId && followingPresenter && subscribedScroll)
              || (presenterSession && currentControllerEmail && subscribedScroll)
              || null
            }
            // Sprint 2 — recipient .afs download. Prop omitted entirely
            // for owners / disabled / already-deleted-blob so the button
            // does not render at all (per state-machine §1.2).
            onDownload={canDownload ? handleDownload : undefined}
            downloadState={canDownload ? downloadState : undefined}
            // B+ — "Send to another device" export. Shown only once a held
            // .afs copy exists locally (canSend). Owners don't see it (no
            // recipient device context); recipients can send a copy to their
            // other enrolled devices.
            // Not inside a co-viewing session either (2026-10-08): a guest's session
            // runs on a 24-hour guest token, and the server now embeds the SESSION's
            // token in the saved .afs — a copy saved mid-session would die with it.
            // A genuine recipient can save their copy from a normal open instead.
            // Clensys 3.1 (2026-10-16): export honours the SAME permissions as
            // Download — the sender's file-level and per-recipient allow_download.
            // Every path that puts a copy on a device is now the sender's call.
            onSend={canSend && !file.is_owner && file.allow_download && !!recipient?.recipient_allow_download && !activeCoViewSessionId && !coviewSessionId ? handleSendToDevice : undefined}
            onQA={file.collection_id && file.qa_enabled ? () => setShowQA(true) : undefined}
            qaUnread={qaUnread}
            // Recipient Feedback launcher (centered blue toolbar button). Same
            // gate as the FeedbackMenu render below (recipient feedback only).
            onFeedback={reviewOpen || ownerSigning ? () => setFeedbackOpen(true) : undefined}
            feedbackDraftCount={(draftDecision ? 1 : 0) + draftComments.length + draftMarkups.length + draftSignatures.length}
          />
          {!firstTileRendered && (
            <AuthLoadingScreen
              overlay
              label="Rendering pages…"
              sublabel="This document is decrypted only for you — pages appear in a moment."
            />
          )}
        </div>
        {presenterSession && participantPanelOpen && (
          <PresenterParticipantPanel
            sessionId={presenterSession.sessionId}
            channel={presenterSession.channel}
            token={token}
            currentPage={currentPage}
            onClose={() => setParticipantPanelOpen(false)}
            fileId={file.id}
            startedAt={presenterSession.startedAt}
          />
        )}
        {/* Data-room Q&A — docked beside the document (flex sibling), so the
            document shrinks to make room instead of being covered. */}
        {showQA && file.collection_id && !locked && (
          <QAPanel
            roomId={file.collection_id}
            fileId={file.id}
            docName={file.name}
            onClose={() => setShowQA(false)}
            onUnread={setQaUnread}
          />
        )}
      </div>

      {presenterSession && (
        <PresenterToolbar
          sessionId={presenterSession.sessionId}
          channel={presenterSession.channel}
          fileId={file.id}
          token={token}
          mode={presenterSession.mode}
          context={presenterSession.context}
          currentPage={currentPage}
          pageCount={totalPages}
          onPageChange={setCurrentPage}
          // Stop = the presentation is over: close the viewer rather than leave
          // the document open with the present prompt re-appearing. The next
          // presentation starts from the dashboard (Pano, 8 Oct 2026).
          onStop={() => { setPresenterSession(null); onClose(); }}
          panelOpen={participantPanelOpen}
          onTogglePanel={() => setParticipantPanelOpen(o => !o)}
          presenterEmail={recipient?.email}
          controllerEmail={currentControllerEmail}
          startedAt={presenterSession.startedAt}
        />
      )}

      {activeCoViewSessionId && coViewingChannel && coViewingJoinedAt && recipient && (
        <CoViewingRecipient
          channel={coViewingChannel}
          mode="synchronized"
          following={followingPresenter}
          email={recipient.email}
          currentPage={currentPage}
          joinedAt={coViewingJoinedAt}
          onPageChange={(page) => setCurrentPage(page)}
          onSessionEnd={() => setSessionEnded(true)}
          onSetFollowing={setFollowingPresenter}
          onScrollChange={(s) => setSubscribedScroll(s)}
          onZoomChange={(z) => setCurrentZoom(z.zoomIndex)}
          sessionId={activeCoViewSessionId}
          accessToken={token}
          freeScrollGranted={freeScrollGranted}
          onFreeScrollChanged={setFreeScrollGranted}
          pointerControlGranted={pointerControlGranted}
          onPointerControlChanged={setPointerControlGranted}
          onRemoteCursor={(c) => setRemoteCursor(c ? { ...c, at: Date.now() } : null)}
        />
      )}

      {showStartModal && (
        <StartSessionModal
          fileId={file.id}
          fileName={file.name}
          token={token}
          onStart={(sessionId, channel, mode, context, startedAt) => {
            setPresenterSession({ sessionId, channel, mode, context, startedAt });
            setShowStartModal(false);
          }}
          onClose={() => setShowStartModal(false)}
        />
      )}

      {sessionEnded && (
        // Hard close the file when the session ends. Permanent recipients
        // re-open via their email link or the recipient portal — no
        // possibility of a lingering open file after the presenter is done.
        <SessionEndedScreen onCloseFile={onClose} />
      )}

      {locked && (
        <LockScreen
          fileName={file.name}
          onUnlock={() => setLocked(false)}
        />
      )}

      {/* Suspicious-tier step-up gate. The 'sender' mechanism is
          handled at the top of the render tree (above the AuthLoading-
          Screen early-return) because sessionId is null while waiting.
          OTP/OAuth still ride alongside the file UI as an overlay
          since the recipient is the actor here, not waiting. */}
      {pendingApprovalId && pendingApprovalMechanism === null && !delegationApprovalId && (
        <StepUpScreen
          approvalId={pendingApprovalId}
          fileName={file.name}
          recipientEmail={recipient?.email ?? ""}
          onApproved={(creds: StepUpCreds) => {
            applyStepUpCredentials(creds);
            setPendingApprovalId(null);
          }}
          onDelegationRequired={(id) => {
            setPendingApprovalId(null);
            setDelegationApprovalId(id);
          }}
        />
      )}

      {delegationApprovalId && (
        <DelegationScreen
          approvalId={delegationApprovalId}
          fileName={file.name}
          recipientEmail={recipient?.email ?? ""}
          onApproved={(creds: StepUpCreds) => {
            applyStepUpCredentials(creds);
            setDelegationApprovalId(null);
          }}
          onCancel={() => {
            setDelegationApprovalId(null);
            setError({
              title: "Open request cancelled",
              body:  "You cancelled this open request. Open the file again from your email to try once more.",
              code:  "CLIENT_APPROVAL_CANCEL",
            });
          }}
        />
      )}

      {downloadModalOpen && (
        <DownloadModal
          fileName={savedFileName}
          onDone={() => setDownloadModalOpen(false)}
        />
      )}

      {downloadError && (
        // Non-blocking error banner for codes that don't justify a
        // full-screen takeover (DOWNLOAD_DISABLED, RECIPIENT_REVOKED on
        // race, generic). BLOB_DELETED takes priority via the
        // DownloadDeletedScreen early-return above.
        <div style={{
          position: 'fixed', bottom: 16, right: 16, zIndex: 999,
          background: '#A32D2D', color: '#fff',
          padding: '10px 14px', borderRadius: 6,
          fontSize: 12, maxWidth: 320,
          fontFamily: 'system-ui',
          display: 'flex', alignItems: 'center', gap: 12,
        }}>
          <span style={{ flex: 1 }}>{downloadError}</span>
          <button
            onClick={() => setDownloadError(null)}
            style={{ background: 'none', border: 'none', color: '#fff', cursor: 'pointer', fontSize: 16, lineHeight: 1 }}
          >×</button>
        </div>
      )}

      {/* Owner placement panel (stage 2). */}
      {placingFields && !locked && (
        <SignatureFieldsPanel
          saved={fields.map((f) => ({ id: f.id, page: f.page, recipient_email: f.recipient_email ?? null, signed: f.signed, signed_by: f.signed_by, signer_kind: f.signer_kind }))}
          drafts={fieldDrafts.map((d) => ({ tempId: d.tempId, page: d.page, recipient_id: d.recipient_id }))}
          recipients={fieldRecipients} saving={savingFields}
          requesting={requesting} onRequest={requestSignatures}
          onAssign={assignFieldDraft} onRemoveDraft={removeFieldDraft} onDeleteSaved={deleteField}
          onSave={saveFields} onClose={() => { setPlacingFields(false); setFieldDrafts([]); }}
          completionEnabled={completionEnabled} countersign={countersign} setCountersign={setCountersign}
          releaseExecutedCopy={signing?.executed_copy ? releaseExecutedCopy : undefined} setReleaseExecutedCopy={setReleaseExecutedCopy}
        />
      )}

      {/* Recipient feedback — unified draft-then-send menu. Overlay only; never
          touches the tile renderer. Flag-gated (recipientFeedback). Owner review
          shows pins/strokes without any menu. */}
      {(reviewOpen || ownerSigning) && sessionId && !locked && (
        <FeedbackMenu
          ownerSigning={ownerSigning}
          fileId={file.id} sessionId={sessionId}
          mode={fbMode} setMode={setFbMode}
          drawTool={drawTool} setDrawTool={setDrawTool}
          drawColor={drawColor} setDrawColor={setDrawColor}
          drawThickness={drawThickness} setDrawThickness={setDrawThickness}
          highlightColor={highlightColor} setHighlightColor={setHighlightColor}
          highlightThickness={highlightThickness} setHighlightThickness={setHighlightThickness}
          draftDecision={draftDecision} setDraftDecision={setDraftDecision}
          draftComments={draftComments} removeDraftComment={removeDraftComment}
          draftMarkups={draftMarkups} removeDraftMarkup={removeDraftMarkup}
          draftSignatures={draftSignatures} removeDraftSignature={removeDraftSignature}
          onSend={sendBatch} sending={sending}
          fieldDraftCount={draftedFieldIds.size} fieldsLeft={fieldsLeftTotal} fileName={file.name}
          open={feedbackOpen} setOpen={setFeedbackOpen}
        />
      )}

      {/* Consent to sign electronically — once per signer per document, before the first pad. */}
      {consentFor && file && sessionId && (
        <EsignConsentSheet fileId={file.id} sessionId={sessionId}
          onAgreed={(at) => { setEsignConsentAt(at); const t = consentFor; setConsentFor(null); setPendingSignature(t); }}
          onDecline={() => setConsentFor(null)} />
      )}
      {/* E-signature capture — after tapping a spot in Sign mode. */}
      {(reviewOpen || ownerSigning) && pendingSignature && !locked && (
        <SignaturePad
          onCancel={() => { setPendingSignature(null); setFbMode("none"); }}
          onDone={addDraftSignature}
          defaultName={ownerSigning ? (file.sender?.full_name || file.sender?.email || "") : (recipient?.email ?? "")}
          primaryLabel={padPrimaryLabel}
          intent={padIntent}
          onSubmit={lastBox ? padSubmit : undefined}
          footer={pureSigning ? (lastBox ? "Signed with your passkey · sent when you press the button" : "Signed with your passkey · sent after the last box") : undefined}
        />
      )}
      {/* Quiet confirmation: the executed copy was saved. */}
      {signNotice && !locked && (
        <div style={{ position: "fixed", bottom: 64, left: "50%", transform: "translateX(-50%)", zIndex: 999, background: "#14311F", border: "1px solid #1B8A57", color: "#CFEFD9", borderRadius: 10, padding: "9px 14px", fontSize: 12.5, fontFamily: "-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif", display: "flex", gap: 12, alignItems: "center", maxWidth: "80vw" }}>
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{signNotice}</span>
          <button onClick={() => setSignNotice(null)} style={{ background: "transparent", border: "none", color: "#CFEFD9", cursor: "pointer", fontSize: 14 }}>×</button>
        </div>
      )}
      {/* Owner countersign: a refused or cancelled Send, said plainly. */}
      {signError && !locked && (
        <div style={{ position: "fixed", bottom: 64, left: "50%", transform: "translateX(-50%)", zIndex: 999, background: "#3A1A1A", border: "1px solid #7A2E2E", color: "#F5C2C2", borderRadius: 10, padding: "9px 14px", fontSize: 12.5, fontFamily: "-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif", display: "flex", gap: 12, alignItems: "center" }}>
          <span>{signError}</span>
          <button onClick={() => setSignError(null)} style={{ background: "transparent", border: "none", color: "#F5C2C2", cursor: "pointer", fontSize: 14 }}>×</button>
        </div>
      )}

      {/* Draft-comment compose — after tapping a spot in Comment mode. */}
      {reviewOpen && pendingComment && !locked && (
        <div onClick={() => { setPendingComment(null); setPendingText(""); }}
          style={{ position: "fixed", inset: 0, zIndex: 10001, background: "rgba(4,6,14,.5)", display: "flex", alignItems: "flex-end", justifyContent: "center" }}>
          <div onClick={(e) => e.stopPropagation()}
            style={{ width: "100%", maxWidth: 440, margin: 12, background: "#141830", border: "1px solid #2E3760", borderRadius: 16, padding: "15px 15px 17px",
              boxShadow: "0 24px 60px rgba(0,0,0,.6)", fontFamily: "-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif", color: "#EAEFFB" }}>
            <div style={{ display: "flex", alignItems: "center", marginBottom: 11 }}>
              <span style={{ fontFamily: "ui-monospace,Menlo,monospace", fontSize: 11, fontWeight: 700, color: "#7C9CF5", background: "#1C2347", padding: "3px 9px", borderRadius: 999 }}><Icon name="message-square" size={11} strokeWidth={2.25} style={{ verticalAlign: -1.5 }} /> COMMENT · PAGE {pendingComment.page}</span>
              <button onClick={() => { setPendingComment(null); setPendingText(""); }} style={{ marginLeft: "auto", background: "none", border: "none", color: "#9098BC", cursor: "pointer", fontSize: 18, lineHeight: 1 }}>×</button>
            </div>
            <textarea value={pendingText} onChange={(e) => setPendingText(e.target.value)} maxLength={1000} autoFocus placeholder="Your comment on this spot…"
              style={{ width: "100%", minHeight: 60, resize: "vertical", boxSizing: "border-box", border: "1px solid #2E3760", background: "#080A14", color: "#EAEFFB", borderRadius: 10, padding: "10px 12px", fontSize: 13, fontFamily: "inherit" }} />
            <div style={{ display: "flex", gap: 9, marginTop: 11 }}>
              <button onClick={addDraftComment} disabled={!pendingText.trim()}
                style={{ flex: 1, background: pendingText.trim() ? "#2E55D4" : "#26305A", color: "#fff", border: "none", borderRadius: 10, padding: 11, fontSize: 13.5, fontWeight: 660, cursor: pendingText.trim() ? "pointer" : "default" }}>Add to drafts</button>
              <button onClick={() => { setPendingComment(null); setPendingText(""); }} style={{ padding: "11px 14px", borderRadius: 10, border: "1px solid #2E3760", background: "transparent", color: "#9098BC", cursor: "pointer", fontSize: 13 }}>Cancel</button>
            </div>
            <div style={{ fontFamily: "ui-monospace,Menlo,monospace", fontSize: 10.5, color: "#666E96", marginTop: 9, textAlign: "center" }}>Draft only — nothing is sent until you press Send.</div>
          </div>
        </div>
      )}
    </>
  );
}
