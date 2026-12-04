import { useState, useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrent, onOpenUrl } from "@tauri-apps/plugin-deep-link";
import { fetch as httpFetch } from "@tauri-apps/plugin-http";
import { openUrl } from "@tauri-apps/plugin-opener";
import { SecureViewer } from "./viewer/SecureViewer";
import { IdleScreen } from "./components/IdleScreen";
import { LockScreen } from "./components/LockScreen";
import { SetupModal } from "./components/SetupModal";
import { SignInScreen } from "./components/SignInScreen";
import { EnrolmentWaitingScreen } from "./components/EnrolmentWaitingScreen";
import { ReauthWaitingScreen } from "./components/ReauthWaitingScreen";
import { LockProvider, useLock, BIOMETRIC_FRESH_MS } from "./contexts/LockContext";
import { supabase } from "./lib/supabase";
import { getActiveSessionToken, getRecipientSession, clearAllRecipientState, clearSessionTokenOnly, saveRecipientSession } from "./lib/recipient-session";
import { WrongAccountScreen } from "./components/WrongAccountScreen";
import { authenticatePasskey, registerPasskey, PasskeyError, reportSigninPath } from "./lib/passkey";
import { recordPasskeyCancel, resetPasskeyFriction } from "./lib/signin-hints";
import { toggleAfsRender } from "./lib/afs-render";
import "./App.css";
import { DebugOverlay } from "./components/DebugOverlay";
import { debugLog } from "./lib/debug-log";
import UpdateBanner from "./components/UpdateBanner";

declare const __API_BASE__: string;
const BASE = (typeof __API_BASE__ !== "undefined" && __API_BASE__) || "https://aspisfile.com";

type Mode = "idle" | "viewer" | "enrol" | "enrol_wait" | "reauth_wait" | "wrong_account";

type ViewerParams = {
  token:   string;
  sig:     string | null;
  env:     string | null;
  present: boolean;
  fields: boolean;   // &fields=true → open in Signature-fields placement (signing flow UX, 4 Dec 2026)
  coview:  string | null;
  // Registration token from the bootstrap page when this is a first-time
  // recipient flow. When present and no session exists, the viewer runs
  // Path B enrolment silently (no SignInScreen — recipient sees one
  // Touch ID prompt in the browser, that's it).
  rt:      string | null;
};

type AfsLink = {
  v:           number;
  type:        string;
  token:       string;
  sig?:        string | null;
  env?:        string | null;
  share_url?:  string | null;
  file_name?:  string | null;
  sender_name?: string | null;
};

function extractFromUrl(url: string): ViewerParams | null {
  try {
    let parsed = new URL(url);

    // Email share links arrive as the tracking-redirect form:
    //   https://aspisfile.com/api/v1/track/click/<id>?r=<encoded /access URL>
    // AASA registers both /access/* AND /api/v1/track/click/* as
    // Universal Link paths so macOS launches AspisFile Viewer for
    // either. Unwrap the inner `r` param to get the real access URL
    // before extracting the token — otherwise extractFromUrl returns
    // null, openLink never fires, the app appears to sit idle after
    // the user taps a share link. Same fix pattern as the mobile
    // parseAccessUrl in lib/recipientAuth.ts.
    if (parsed.pathname.includes("/track/click/")) {
      const r = parsed.searchParams.get("r");
      if (r) {
        try { parsed = new URL(r); } catch { /* fall through, original parsed used */ }
      }
      // No ?r — emails sent 2026-09-03/04 (server-side-redirect form). The
      // dispatch sites pre-resolve those via resolveTrackingUrl() BEFORE
      // calling extractFromUrl; reaching here without ?r means resolution
      // failed, so returning null (below) is the honest outcome.
    }

    // Three URL shapes to recognise:
    //
    //   /access/<token>?sig=…&env=…
    //     Standard share link. Universal Link or web → browser fallback.
    //
    //   aspisfile://open?token=…&coview=…&rt=…
    //     Custom-scheme deep link, fired by browser-side AppRequiredScreen
    //     or FirstTimeBootstrap once they detect AspisFile is installed.
    //
    //   /coview/<sessionId>?t=<token>
    //     Co-viewing join link. AASA claims /coview/* so macOS hands
    //     this URL straight to AspisFile, bypassing the browser-side
    //     AppRequiredScreen that would otherwise re-shape it into the
    //     aspisfile:// form. Without translation here, openLink never
    //     fires and the recipient sits on IdleScreen (v1.8.11/v1.8.12
    //     trace).
    let token:  string | undefined;
    let coview: string | null = parsed.searchParams.get("coview");
    const coviewParts = parsed.pathname.split("/coview/");
    const accessParts = parsed.pathname.split("/access/");
    if (coviewParts[1]) {
      // Universal Link coview shape: token is in ?t=, session in path.
      coview = coviewParts[1].split("?")[0].split("/")[0];
      token  = parsed.searchParams.get("t") ?? undefined;
    } else if (accessParts[1]) {
      token = accessParts[1].split("?")[0].split("/")[0];
    } else {
      token = parsed.searchParams.get("token") ?? undefined;
    }
    if (!token) return null;

    return {
      token,
      sig:     parsed.searchParams.get("sig"),
      env:     parsed.searchParams.get("env"),
      present: parsed.searchParams.get("present") === "true",
      // Signing flow UX (4 Dec 2026): the file page's "place the boxes" button
      // asks the viewer to open straight into Signature-fields placement.
      fields:  parsed.searchParams.get("fields") === "true",
      coview,
      rt:      parsed.searchParams.get("rt"),
    };
  } catch {
    return null;
  }
}

// Token-less tracking link (emails sent 2026-09-03/04): the deliverability
// rewrite dropped ?r from /api/v1/track/click/<id> links, so the URL itself
// carries no /access token any more — the SERVER resolves the destination via
// a redirect. Recover it the way a browser would: fetch the URL (plugin-http
// follows redirects, no CORS) and read the final /access/<token> URL. URLs of
// any other shape pass through untouched. 8s cap so a network stall can't
// hold the deep-link dispatch hostage.
async function resolveTrackingUrl(url: string): Promise<string> {
  try {
    const parsed = new URL(url);
    if (!parsed.pathname.includes("/track/click/")) return url;
    if (parsed.searchParams.get("r")) return url;   // legacy form — parsed locally
    const res = await Promise.race([
      httpFetch(url, { method: "GET" }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000)),
    ]);
    if (res && typeof res === "object" && "url" in res && (res as Response).url) {
      return (res as Response).url;
    }
  } catch { /* fall through — extractFromUrl returns null and the app stays put */ }
  return url;
}

// Phase 1 post-sprint fix — bring the Tauri window to the foreground
// whenever a deep-link arrives. Without this, the browser-side
// AppRequiredScreen waits 2-8 seconds for `document.hidden` to fire
// as its proxy for "the OS routed to the viewer", but Tauri's
// plugin-deep-link doesn't automatically surface the window — the
// JS callback fires while the window stays in the same focus state.
// On cold-start this usually works because Tauri creates the window
// visible+focused; on warm-start the running window may stay hidden
// or minimised. Calling show + unminimize + setFocus from JS makes
// the browser tab reliably lose visibility, which the web side
// detects as "viewer opened" and suppresses the download modal.
async function bringWindowToFront(): Promise<void> {
  try {
    const win = getCurrentWindow();
    await win.show();
    await win.unminimize();
    await win.setFocus();
  } catch (err) {
    // Non-fatal — focus is a UX nicety, not a security requirement.
    console.warn("[deep-link] bringWindowToFront failed:", err);
  }
}

// Path B enrolment return — the browser-side /enroll/desktop page
// fires aspisfile://enrol-complete?session_token=…&email=…&passkey
// _id=…&expires_in=… after a successful WebAuthn ceremony. We
// persist the session token via saveRecipientSession() and return
// true so the caller can dismiss SignInScreen and replay any
// pending share-link. Returns false for any other URL shape so
// the caller falls through to OAuth / access-token handling.
// WS5 handoff — the browser enrolment page (/enroll/desktop), after a
// confirmed failure (a retry ALSO failed), fires aspisfile://setup-code?email=…
// so a stuck recipient can finish in-app with an emailed code + native Touch ID
// instead of fighting a broken browser. It carries ONLY the email; the access
// token stays in the viewer (enrolWaitRef) and never travels over the URL.
function tryParseSetupCodeHandoff(url: string): { email: string | null } | null {
  try {
    const u = new URL(url);
    const isHandoff =
      u.host === 'setup-code' ||
      u.pathname === '/setup-code' ||
      u.pathname.endsWith('/setup-code');
    if (u.protocol !== 'aspisfile:' || !isHandoff) return null;
    return { email: u.searchParams.get('email') };
  } catch {
    return null;
  }
}

function tryHandleEnrolComplete(url: string): { email: string } | null {
  try {
    const u = new URL(url);
    // Tauri's url parsing of `aspisfile://enrol-complete?...` puts
    // "enrol-complete" in the host slot, not the pathname. Be
    // permissive across both interpretations.
    const isComplete =
      u.host === 'enrol-complete' ||
      u.pathname === '/enrol-complete' ||
      u.pathname.endsWith('/enrol-complete');
    if (u.protocol !== 'aspisfile:' || !isComplete) return null;

    const token     = u.searchParams.get('session_token');
    const email     = u.searchParams.get('email');
    const passkeyId = u.searchParams.get('passkey_id');
    const expiresIn = parseInt(u.searchParams.get('expires_in') ?? '28800', 10);

    if (!token || !email || !passkeyId) return null;

    saveRecipientSession({
      email,
      token,
      passkeyId,
      expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 28800,
    });
    return { email };
  } catch {
    return null;
  }
}

// The rt auto-enrolment flow now lives inside AppContent as
// beginAutoEnrolment (below). It moved in-component so it can drive the
// visible EnrolmentWaitingScreen + the enrol-status poll — the recipient
// no longer sits on a blank IdleScreen, and a blocked aspisfile:// deep
// link can no longer strand them. Mac + Windows: pure fetch + UI.

// Sign in with a passkey ALREADY on this device. The common case the
// viewer previously mishandled: the recipient is enrolled (e.g. an
// iCloud-synced passkey from another Mac, or this same Mac after the
// local session token expired / was never stored — a self-share), but
// has no active session token locally. The old flow assumed "no session
// = must enrol" and forced the fresh-code path, which dead-ended at
// register-verify's already-registered-on-this-device guard.
//
// Here we fetch the recipient_email from /meta, then run a standard
// authentication ceremony (native AS bridge → Touch ID on macOS,
// Windows Hello via WKWebView2 elsewhere). authenticatePasskey saves
// the recipient session on success. Returns true if a session was
// minted, false if no usable passkey is on this device (caller then
// falls back to the fresh-code enrolment path).
// Layer A (native consolidation): return a DISCRIMINATED outcome, not a bare
// boolean, so the caller can tell a user-CANCEL apart from a real failure — the
// conflation that sent every cancel (and Kobus) to the browser. Behaviour is
// unchanged for now; Layer B routes 'cancelled' to a native retry instead.
// 'reenroll' (WS2a): the device signed with a credential the server no longer
// holds (revoked / orphaned) — route to a fresh code→register sign-in, not the
// browser re-auth (which would fail the same way).
type SignInOutcome = 'success' | 'cancelled' | 'failed' | 'reenroll';

async function trySignInWithExistingPasskey(token: string): Promise<SignInOutcome> {
  try {
    // No-Hello guard (2026-09-08): a Windows machine without a platform
    // authenticator gets only the dead-end USB-key dialog from the native
    // bridge — report 'failed' so the caller takes the code/browser path.
    try {
      const plat = await invoke<string>("get_platform");
      if (plat === "windows" && !(await invoke<boolean>("biometric_available"))) return 'failed';
    } catch { /* fall through to the normal attempt */ }
    const metaRes = await fetch(`${BASE}/api/v1/access/${token}/meta`);
    if (!metaRes.ok) return 'failed';
    const meta = await metaRes.json() as { recipient_email?: string };
    if (!meta.recipient_email) return 'failed';
    await authenticatePasskey({ email: meta.recipient_email });
    return 'success';
  } catch (err) {
    // A user-cancel must NOT be treated the same as a hard failure (no
    // discoverable passkey, server-rejected assertion, network, etc.).
    if (err instanceof PasskeyError && err.kind === 'cancelled') return 'cancelled';
    // WS2a — the server doesn't have this device's credential → recover, don't fail.
    if (err instanceof PasskeyError && err.kind === 'credential_not_found') return 'reenroll';
    return 'failed';
  }
}

// Phase 1 Day 12.5 — recognise OAuth callbacks (aspisfile://auth/
// callback?code=…) coming back from the external browser after
// StepUpScreen launches a Google/Microsoft/Apple sign-in. Returns
// true when the URL was handled (caller skips access-token routing).
async function tryHandleOAuthCallback(url: string): Promise<boolean> {
  try {
    const u = new URL(url);
    const isCallback =
      (u.host === "auth" && u.pathname === "/callback") ||
      // Some URL parsers route the path differently for custom schemes
      u.pathname.endsWith("/auth/callback");
    if (!isCallback) return false;

    const code = u.searchParams.get("code");
    if (code) {
      const { error } = await supabase.auth.exchangeCodeForSession(code);
      if (error) console.warn("[oauth-cb] exchangeCodeForSession failed:", error.message);
    }
    // StepUpScreen's window-focus listener picks up the new session
    // from the Supabase client and calls /resolve-oauth itself —
    // App.tsx just owns the code exchange, not the approval lifecycle.
    return true;
  } catch (err) {
    console.warn("[oauth-cb] handler threw:", err);
    return false;
  }
}

function checkLaunchArgs(): ViewerParams | null {
  // Tauri passes the URL as a launch argument when opened via deep link
  const args = window.location.search;
  if (!args) return null;
  const params = new URLSearchParams(args);
  const url = params.get("url");
  if (url) return extractFromUrl(url);
  return null;
}

function AppContent() {
  const [mode, setMode] = useState<Mode>("idle");
  const [viewerParams, setViewerParams] = useState<ViewerParams | null>(null);
  // Mirror of `mode` for the window-close handler (registered once at mount).
  const modeRef = useRef<Mode>("idle");
  useEffect(() => { modeRef.current = mode; }, [mode]);

  // #7 — transient "busy" message shown OVER the IdleScreen home while a link is
  // being processed (fetching meta, native Touch ID sign-in, native enrolment).
  // Without it the recipient stares at the static home for the 1–3s the passkey
  // ceremony takes and assumes nothing happened. The overlay is gated on
  // mode === "idle", so every terminal branch (viewer / enrol / enrol_wait /
  // reauth_wait) dismisses it automatically; the effect below is the backstop
  // that clears it whenever we leave idle, so the next idle starts clean.
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => { if (mode !== "idle") setBusy(null); }, [mode]);

  // macOS/Windows: closing the window while a DOCUMENT is open should return to
  // the passkey-gated viewer home instead of quitting — so the app stays in the
  // Dock/taskbar and is easy to relaunch (Mac has no desktop shortcut).
  // SECURITY: this routes through the EXACT SAME path as the in-app close
  // (setMode('idle') → SecureViewer unmounts → its cleanup fires session_ended,
  // sessionStore.clear() and POST /close, terminating the viewer_session and
  // wiping the in-memory session key). The doc is fully torn down; re-opening
  // requires the whole passkey/binding/session-start pipeline again. Closing
  // from the home (or any non-document screen) is NOT intercepted → the window
  // closes and the app quits, so nothing stays resident in the background.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    getCurrentWindow().onCloseRequested((event) => {
      if (modeRef.current === "viewer") {
        event.preventDefault();
        setMode("idle");
        setViewerParams(null);
        return;
      }
      // Home / non-document screen — fully quit. macOS keeps the app resident
      // after a plain window close, so the red button appears to do nothing;
      // exit explicitly (fall back to destroying the window if the command fails).
      event.preventDefault();
      invoke("quit_app").catch(() => { getCurrentWindow().destroy().catch(() => {}); });
    }).then((fn) => { unlisten = fn; }, () => { /* listener unavailable — default close */ });
    return () => { if (unlisten) unlisten(); };
  }, []);
  // Set when a deep-link's file recipient doesn't match the viewer's bound
  // identity — drives the WrongAccountScreen (deliberate switch, never silent).
  const [wrongAccount, setWrongAccount] = useState<{ fileRecipient: string; boundEmail: string; params: ViewerParams } | null>(null);
  // Pre-fills the enrolment-code screen's email field (set from a CODE_REQUIRED
  // response on a "Verified first open" file) so it can't be mistyped.
  const [enrolPrefill, setEnrolPrefill] = useState<string | null>(null);
  // Access token for the file that routed us to the manual code screen, so the
  // screen's "Email me a code" action can call request-fresh-code. Null when the
  // screen is reached from idle (no file context) — the resend button is hidden.
  const [enrolToken, setEnrolToken] = useState<string | null>(null);
  // Cold sign-in — the viewer is not signed in and has no file token; the manual
  // screen leads with email → "Email me a code" (token-less endpoint). The
  // universal "not signed in" entry (default + failure fallback), no limbo.
  const [enrolCold, setEnrolCold] = useState(false);
  // Layer B: when the enrol screen is reached because a returning user CANCELLED
  // the native passkey sheet, this holds a one-tap "Sign in with your passkey"
  // retry (re-runs the buffered link's sign-in). null for every other enrol
  // entry (CODE_REQUIRED, error fallback, idle) — no passkey to retry there.
  const [enrolRetry, setEnrolRetry] = useState<(() => void) | null>(null);
  // True when we reached the enrol screen via CODE_REQUIRED — the server ALREADY
  // auto-emailed the one-time code, so the screen should skip the "Email me a
  // code" gate and land straight on "enter the code we sent you" (otherwise the
  // user re-requests and gets a confusing second code).
  const [enrolCodeSent, setEnrolCodeSent] = useState(false);
  // Drives EnrolmentWaitingScreen — the visible, self-completing state for
  // the rt auto-enrolment path (replaces sitting on a blank IdleScreen).
  const [enrolWait, setEnrolWait] = useState<
    { rt: string; token: string; email: string | null; url: string | null; openFailed: boolean; startError: string | null } | null
  >(null);
  // Mirror of enrolWait for the deep-link dispatch closures (set up once at
  // mount) — lets the WS5 setup-code handoff read the CURRENT access token +
  // email without the token ever travelling over the aspisfile:// URL.
  const enrolWaitRef = useRef(enrolWait);
  useEffect(() => { enrolWaitRef.current = enrolWait; }, [enrolWait]);
  // Drives ReauthWaitingScreen — the visible, self-completing cross-vault
  // re-auth path (session expired + passkey not usable by the native bridge).
  const [reauth, setReauth] = useState<
    { token: string; email: string | null; url: string | null; openFailed: boolean } | null
  >(null);
  // pendingLink: a deep-link arrived while the recipient wasn't enrolled.
  // Buffer it, route to SignInScreen, replay it once enrolment completes.
  // Without this gate the server returns BINDING_REQUIRED 403 from
  // /api/v1/mobile/access and the user sees a generic "Session start
  // failed (403)" error in the viewer instead of a recoverable flow.
  //
  // Ref-only (no companion state) because no part of the UI needs to
  // re-render when it changes — only the deep-link useEffect closure
  // and completeEnrolment() read it. State here would trip TS6133
  // because nothing references the reactive value.
  const pendingLinkRef = useRef<ViewerParams | null>(null);
  // Per-token count of native passkey-sheet attempts this session — caps the OS
  // cross-device QR so it can never loop (see the returning_authenticate branch).
  const nativeAuthTriesRef = useRef<Record<string, number>>({});
  // Guards against the enrol session completing twice — the aspisfile://
  // deep link and the enrol-status poll can both report success; only the
  // first should replay the buffered file link.
  const enrolCompletedRef = useRef(false);
  // Loop guard for the stale-session self-heal (handleSessionInvalid).
  const sessionHealRef = useRef<{ token: string; count: number }>({ token: "", count: 0 });
  // Cold-start: counts per-file-biometric mutex retries so a deep link isn't
  // dropped while the LockScreen's unlock biometric is still settling.
  const bioRetryRef = useRef(0);
  const { setupComplete, lastBiometricAt, recordBiometric, locked: appLocked, initialised: lockInitialised, tryBeginBiometric, endBiometric, biometricAvailable } = useLock();
  const [hasSession, setHasSession] = useState(false);

  // openLink as a ref so deferred callbacks (Tauri event listeners,
  // cold-start drains) read the LATEST closure each call. openLink is
  // redeclared every render; useEffect-captured copies otherwise see
  // appLocked / lastBiometricAt from first render only — which made
  // .afs cold-start route to IdleScreen instead of the file because
  // the stale closure said "appLocked=false" while reality said true.
  const openLinkRef = useRef<((p: ViewerParams) => void) | null>(null);
  // Once-only guard for the cold-start .afs drain — without it, every
  // subsequent app-lock cycle would re-fire take_pending_afs and the
  // user would see their file re-opened on every unlock.
  const drainedAfsRef = useRef(false);
  // One-shot: set by an explicit Sign out (IdleScreen / LockScreen) just before
  // it reloads the app. On that reload getCurrent()/take_pending_afs would
  // otherwise re-deliver the ORIGINAL launch file link and auto-fire its passkey
  // — signing you straight back in as the account you just left, and leaving no
  // way to sign in as a different email. Read+clear the flag ONCE at first render
  // (before any effect runs) so the two launch-replay paths skip it and land on a
  // clean cold sign-in instead. Runtime onOpenUrl (a NEW file link clicked after
  // sign-out) is NOT gated — only the stale relaunch replay is suppressed.
  const signedOutRef = useRef<boolean>((() => {
    try {
      if (sessionStorage.getItem("ax_signed_out") === "1") {
        sessionStorage.removeItem("ax_signed_out");
        return true;
      }
    } catch { /* no sessionStorage */ }
    return false;
  })());

  async function openLink(params: ViewerParams) {
    debugLog('coview', 'openLink', {
      token: params.token?.slice(0,8),
      coview: params.coview?.slice(0,8) ?? null,
      rt: params.rt ? 'present' : null,
      present: params.present,
      hasSession: !!getActiveSessionToken(),
      appLocked,
      lockInitialised,
    });
    // Launch beacon — tell the web Inbox the viewer received this link, the
    // instant we get it (before auth / Touch ID / the file loads), so it can
    // confirm "the viewer opened" without guessing and drop its get-the-viewer
    // prompt. Fire-and-forget; recipient (non-owner) tokens only.
    if (params.token && !params.present) {
      fetch(`${BASE}/api/v1/viewer/launching`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: params.token }),
      }).catch(() => { /* best-effort */ });
    }
    // Wait for LockProvider to finish reading setupComplete from
    // local storage. On cold-start the deep-link arrives before
    // LockProvider initialises — appLocked is still its default
    // false, so openLink falls through to the per-file biometric
    // gate and fires Touch ID #1. Half a second later LockProvider
    // sets appLocked=true and LockScreen renders over the viewer,
    // demanding Touch ID #2. Stash here and let the lock-replay
    // effect re-fire once initialisation is done; the freshly-
    // recorded biometric from LockScreen will dedup the per-file
    // gate so the user sees ONE prompt instead of two.
    if (!lockInitialised) {
      pendingLinkRef.current = params;
      debugLog('coview', 'openLink !lockInitialised → stashed', { coview: params.coview?.slice(0,8) ?? null });
      return;
    }
    // ── SECURITY INVARIANT (memory: feedback-viewer-identity-binding) ──
    // The file's recipient MUST match the identity this viewer is signed in
    // as. NEVER silently re-authenticate as a different recipient (that's the
    // c41da75 regression). If a bound identity exists and the file is for a
    // different recipient, block and require an explicit account switch.
    // Owner/present tokens are exempt — the owner has no recipient row for
    // their own file. Only fetch /meta when a bound identity exists, so a
    // fresh/unbound viewer (first enrolment) is unaffected.
    if (!params.present) {
      const boundEmail = getRecipientSession()?.email?.toLowerCase() ?? null;
      if (boundEmail) {
        let fileRecipient: string | null = null;
        try {
          const metaRes = await fetch(`${BASE}/api/v1/access/${params.token}/meta`);
          if (metaRes.ok) {
            const m = await metaRes.json() as { recipient_email?: string };
            fileRecipient = m.recipient_email?.toLowerCase() ?? null;
          }
        } catch { /* network — fall through; the server still enforces binding */ }
        if (fileRecipient && fileRecipient !== boundEmail) {
          pendingLinkRef.current = null;
          setWrongAccount({ fileRecipient, boundEmail, params });
          setMode('wrong_account');
          return;
        }
      }
    }
    // Phase A+ Stage 7 gate (2026-05-29): only enrolled recipients can
    // open files. The server enforces this via BINDING_REQUIRED 403 if
    // no Bearer is present; we do the client-side route here so the
    // un-enrolled user lands on a useful screen (SignInScreen) and
    // can replay the link after entering their enrolment code.
    //
    // Owner-token flows (present=true from "Present this file" on the
    // dashboard) are exempt — the X-Access-Token header IS the auth,
    // and the /mobile/access route skips the binding check when
    // is_owner_token=true. Without this exemption, a presenter whose
    // recipient session has expired hits enrolment instead of mounting
    // the viewer for their own file.
    if (!params.present && !getActiveSessionToken()) {
      pendingLinkRef.current = params;
      setBusy("Opening your file…"); // #7 — replace the static home while we work
      debugLog('coview', 'openLink no session → stashed pendingLinkRef', { coview: params.coview?.slice(0,8) ?? null });
      // First-time bootstrap path A — deep link carries a registration
      // token (rt) from /access/<token>'s server-rendered bootstrap
      // page. Skip SignInScreen entirely.
      if (params.rt) {
        beginAutoEnrolment(params.token, params.rt);
        return;
      }
      // First-time bootstrap path B — Universal Link bypassed the
      // browser bootstrap page entirely (AASA claims /access/* for
      // AspisFile so macOS hands the URL straight to us without rt).
      // Try to fetch a fresh registration_token from the server.
      //   - Server returns rt → first-time recipient → silent enrol
      //   - Server returns 404 → already-enrolled but passkey isn't
      //     on this device (different iCloud account / Windows /
      //     different ecosystem). Auto-call request-fresh-code so
      //     the recipient gets a fresh enrolment code email, and
      //     drop them into SignInScreen with the email pre-filled
      //     so they can enter the code without typing the email.
      const plat = await invoke<string>("get_platform").catch(() => "unknown");
      fetch(`${BASE}/api/v1/access/${params.token}/registration-token?platform=${encodeURIComponent(plat)}`)
        .then(async (r) => {
          // "Verified first open" flagged file — the server refuses to mint a
          // codeless registration token (CODE_REQUIRED, 403). The recipient's
          // mailbox code is their proof of control, so route straight to the
          // enrolment-code screen with the email pre-filled instead of falling
          // through to the passkey-signin / browser-reauth recovery (which
          // dead-ends for a first-time recipient who has no passkey yet).
          if (r.status === 403) {
            const body = await r.json().catch(() => null);
            if (body?.error === 'CODE_REQUIRED') {
              // Server already auto-emailed the code (codeSent=true) → land on the
              // "enter your code" screen, not the "Email me a code" gate.
              enterManualEnrol(body.recipient_email ?? undefined, params.token, undefined, undefined, true);
              return { handled: true, rt: undefined };
            }
          }
          const j = r.ok ? await r.json() : null;
          return { handled: false, rt: (j as { registration_token?: string } | null)?.registration_token };
        })
        .then(async (res: { handled: boolean; rt?: string }) => {
          if (res.handled) return;
          const rt = res.rt;
          if (rt) {
            beginAutoEnrolment(params.token, rt);
            return;
          }
          // Already enrolled, but no local session. Before forcing a
          // fresh enrolment code, try to SIGN IN with a passkey already
          // on this device (iCloud-synced / Windows Hello / same-device
          // expired-session). This is the path the viewer was missing —
          // authenticatePasskey was never called anywhere, so every
          // session-less open went to enrolment and dead-ended on
          // register-verify's already-registered guard.
          // Never LOOP the OS cross-device QR. After two native passkey attempts
          // for this file that didn't land (e.g. a cross-ecosystem Google-PM
          // passkey Apple can't use, if the server-side guard didn't catch it),
          // stop re-summoning the sheet and go straight to mailbox-code
          // re-enrolment (Andrew hit the QR 3× on 2026-08-26).
          const tries = nativeAuthTriesRef.current[params.token] ?? 0;
          if (tries >= 2) {
            enterManualEnrol(undefined, params.token, true);
            return;
          }
          nativeAuthTriesRef.current[params.token] = tries + 1;
          setBusy("Signing you in…"); // #7 — native Touch ID sheet is about to appear
          reportSigninPath('returning_authenticate', 'started');
          const outcome = await trySignInWithExistingPasskey(params.token);
          if (outcome === 'success') {
            reportSigninPath('returning_authenticate', 'success');
            // The passkey ceremony just proved presence — dedup the
            // per-file native biometric gate, clear the buffered link,
            // and replay so openLink mounts the viewer (session now set).
            resetPasskeyFriction(); // #5 — a win clears any escalation
            recordBiometric();
            pendingLinkRef.current = null;
            openLinkRef.current?.(params);
            return;
          }
          if (outcome === 'reenroll') {
            // WS2a — the device holds a credential the server no longer has
            // (revoked / orphaned, e.g. Kobus's stale Google-PM passkey). NOT a
            // dead-end: route to a fresh code→register sign-in, exactly like a
            // first-time recipient. No passkey-retry button (the passkey is
            // gone); the buffered link (pendingLinkRef) replays on completion so
            // the file opens. The mailbox code is the proof of control.
            reportSigninPath('recovery_reenroll', 'reenroll');
            enterManualEnrol(undefined, params.token, true);
            return;
          }
          if (outcome === 'cancelled') {
            reportSigninPath('returning_authenticate', 'cancelled');
            recordPasskeyCancel(); // #5 — escalate to the code path after repeats
            // Layer B: a user-CANCEL of the native sheet stays NATIVE — land on
            // the in-viewer "Sign in to AspisFile Viewer" screen (email-me-a-code,
            // no dead-end), NEVER the browser. The buffered link (pendingLinkRef,
            // set above) replays on completion, so the file opens after sign-in.
            // NB: only fires on macOS — on Windows authenticatePasskey throws a
            // SecurityError (WebView2 origin ≠ aspisfile.com RP) → 'failed', so
            // Windows keeps the browser fallback below until its native Win32
            // bridge ships.
            enterManualEnrol(undefined, params.token, true, () => {
              // One-tap retry: re-open the buffered link, which re-runs the whole
              // sign-in (native passkey sheet again). Success replays → file opens.
              const p = pendingLinkRef.current;
              if (p) openLinkRef.current?.(p);
            });
            return;
          }
          // 'failed' — a genuine native bridge failure (macOS) or the Windows
          // WebView2 RP-mismatch. Last-resort browser re-auth (unchanged): a real
          // assertion (any vault, phone-QR) mints a session via the reauth-status
          // poll. beginBrowserReauth falls back to the code path if it can't
          // resolve the recipient.
          reportSigninPath('returning_authenticate', 'failed');
          reportSigninPath('browser_fallback', 'started');
          beginBrowserReauth(params.token);
        })
        .catch(() => enterManualEnrol(undefined, params.token));
      return;
    }
    // Per-file biometric gate (2026-05-30): every file open requires a
    // fresh Touch ID / Windows Hello prompt. The Tauri command wraps
    // macOS LocalAuthentication.evaluatePolicy / Windows Hello —
    // native dialogs, not WebAuthn, so this is unaffected by the
    // WKWebView WebAuthn limitation that broke in-window enrolment.
    //
    // App-level lock takes precedence: if LockScreen is currently
    // showing, defer the deep-link until it dismisses. The unlock
    // sets lastBiometricAt; the deferred replay below sees the fresh
    // timestamp and skips its own prompt. Mirrors the mobile
    // access/[token] gate. Without this, two concurrent
    // authenticate_biometric calls overlap → SIGABRT (confirmed via
    // mobile crash log AspisFile-2026-05-30-213211.ips).
    if (appLocked) {
      pendingLinkRef.current = params;
      return;
    }

    // Dedup: skip the prompt if the user just biometrically unlocked
    // the app within the last 30s (BIOMETRIC_FRESH_MS). That single
    // verification proves presence for both "unlock the app" and
    // "open this file" as one logical action — no double Touch ID.
    const sinceLast = Date.now() - lastBiometricAt;
    debugLog('coview', 'per-file gate', {
      lastBiometricAt,
      sinceLast,
      freshMs: BIOMETRIC_FRESH_MS,
      dedupPass: sinceLast < BIOMETRIC_FRESH_MS,
    });
    if (sinceLast < BIOMETRIC_FRESH_MS) {
      bioRetryRef.current = 0;
      setViewerParams(params);
      setMode("viewer");
      return;
    }

    // No LOCAL authenticator (no Windows Hello / Touch ID) → skip this gate.
    // It calls authenticate_biometric, which hard-FAILS on such machines
    // ("Authentication failed or cancelled"), so openLink returned and the
    // file never opened — confirmed by the v1.9.35 trace. It worked before
    // ONLY when the app-lock unlock had just recorded a fresh biometric to
    // dedup against; turning auto-lock off removed that, exposing this. The
    // recipient's passkey session already proved identity, and the same
    // reasoning already exempts the app-lock + idle-lock on these machines.
    if (!biometricAvailable) {
      debugLog('coview', 'per-file gate: no local authenticator → skip (session already proved identity)');
      bioRetryRef.current = 0;
      setViewerParams(params);
      setMode("viewer");
      return;
    }

    // Hard mutex — defends against the rare race where appLocked is
    // false but LockScreen's still-fading attemptBiometric is in
    // flight. Without this, openLink could fire authenticate_biometric
    // concurrent with LockScreen's, same crash scenario as mobile.
    if (!tryBeginBiometric()) {
      // COLD-START FIX: the LockScreen's just-finished unlock biometric is
      // still settling, so the per-file mutex is briefly held. The old code
      // returned here and DROPPED the deep link (the replay had already
      // cleared pendingLinkRef) — leaving the user stuck on "Opening…" with
      // nothing mounted, needing a manual retry. Instead, re-fire shortly
      // until the mutex frees, capped to avoid a loop.
      debugLog('coview', 'per-file gate: tryBeginBiometric busy → retry', { attempt: bioRetryRef.current });
      if (bioRetryRef.current < 6) {
        bioRetryRef.current += 1;
        window.setTimeout(() => openLinkRef.current?.(params), 300);
      } else {
        bioRetryRef.current = 0;   // give up after ~1.8s; a fresh open recovers
      }
      return;
    }
    debugLog('coview', 'per-file gate: invoking authenticate_biometric');
    try {
      await invoke<void>("authenticate_biometric");
      recordBiometric();
      debugLog('coview', 'per-file gate: biometric ok');
    } catch (err) {
      debugLog('coview', 'per-file gate: biometric err', { err: String(err) });
      return;
    } finally {
      endBiometric();
    }
    bioRetryRef.current = 0;
    setViewerParams(params);
    setMode("viewer");
  }

  // Kick off the rt auto-enrolment flow AND show a visible, self-
  // completing waiting screen. Opens the browser for the WebAuthn
  // ceremony, then EnrolmentWaitingScreen polls enrol-status so a
  // blocked deep link can't strand the recipient. Mac + Windows: this
  // is pure fetch + UI, no native/platform-specific code.
  async function beginAutoEnrolment(token: string, rt: string): Promise<void> {
    enrolCompletedRef.current = false;
    let email: string | null = null;
    try {
      const metaRes = await fetch(`${BASE}/api/v1/access/${token}/meta`);
      if (metaRes.ok) {
        const meta = await metaRes.json() as { recipient_email?: string };
        email = meta.recipient_email ?? null;
      }
    } catch { /* fall through — handled below */ }

    if (!email) {
      // Can't build the enrol URL without the recipient email. Show a
      // clear, actionable screen instead of silently sitting on idle.
      setEnrolWait({
        rt, token, email: null, url: null, openFailed: false,
        startError: "We couldn't start secure setup. Reopen the file link from your email to try again.",
      });
      setMode("enrol_wait");
      return;
    }

    // #6 — first-open register NATIVELY, in-window, no browser round-trip:
    // macOS via the AS bridge (Touch ID), Windows via the Win32 WebAuthn bridge
    // (Hello / phone-QR / security key). Both build clientDataJSON with
    // origin=https://aspisfile.com so register-verify accepts it. registerPasskey
    // saves the recipient session on success, so we replay the buffered link and
    // the file opens — same shape as trySignInWithExistingPasskey's success path.
    // Only Linux/other keeps the browser enrol.
    let platform = "unknown";
    try { platform = await invoke<string>("get_platform"); } catch { /* keep browser fallback */ }
    if (platform === "macos" || platform === "windows") {
      reportSigninPath('first_open_register', 'started', { platform, email });
      try {
        setBusy("Setting up secure access…"); // #7 — native register in progress
        await registerPasskey({ email, registrationToken: rt, deviceLabel: platform === "windows" ? "AspisFile Windows" : "AspisFile Mac" });
        // Enrolled + session saved natively. Replay the buffered link → open.
        reportSigninPath('first_open_register', 'success', { platform, email });
        resetPasskeyFriction(); // #5 — a win clears any escalation
        enrolCompletedRef.current = true;
        recordBiometric();
        const p = pendingLinkRef.current;
        pendingLinkRef.current = null;
        if (p) openLinkRef.current?.(p);
        return;
      } catch (err) {
        // User cancelled the Touch ID sheet — stay NATIVE (never the browser).
        // Land them on the manual screen with a one-tap passkey retry, exactly
        // like Layer B's cancel handling for existing-passkey sign-in.
        if (err instanceof PasskeyError && err.kind === "cancelled") {
          reportSigninPath('first_open_register', 'cancelled', { platform, email });
          recordPasskeyCancel(); // #5 — escalate to the code path after repeats
          enterManualEnrol(email, token, true, () => beginAutoEnrolment(token, rt));
          return;
        }
        // Genuine failure (network, server-rejected, no authenticator) — fall
        // through to the browser enrol, which is the proven universal path.
        reportSigninPath('first_open_register', 'failed', { platform, email, errorName: err instanceof PasskeyError ? err.kind : String((err as any)?.name ?? '') });
        reportSigninPath('browser_fallback', 'started', { platform, email });
        console.warn("[auto-enrolment] native register failed, falling back to browser:", err);
      }
    }

    const url = new URL(`${BASE}/enroll/desktop`);
    url.searchParams.set('email', email);
    url.searchParams.set('rt',    rt);

    let openFailed = false;
    try {
      await openUrl(url.toString());
    } catch (err) {
      console.warn('[auto-enrolment] openUrl failed:', err);
      openFailed = true;
    }

    setEnrolWait({ rt, token, email, url: url.toString(), openFailed, startError: null });
    setMode("enrol_wait");
  }

  // Cross-vault re-auth (Phase 2). The recipient is enrolled but their passkey
  // isn't usable by the native bridge on this device (e.g. a Google/Windows-
  // vault passkey). Open the browser sign-in page — a real WebAuthn assertion,
  // any vault, phone-QR capable — and show a waiting screen that polls
  // reauth-status until a session is minted. Native bridge stays the fast path
  // (tried first, above). Mac + Windows: pure fetch + UI, no deep-link needed.
  async function beginBrowserReauth(token: string): Promise<void> {
    enrolCompletedRef.current = false;
    let email: string | null = null;
    try {
      const metaRes = await fetch(`${BASE}/api/v1/access/${token}/meta`);
      if (metaRes.ok) {
        const meta = await metaRes.json() as { recipient_email?: string };
        email = meta.recipient_email ?? null;
      }
    } catch { /* handled below */ }

    if (!email) {
      // Can't resolve the recipient — fall back to the code path, which is
      // still actionable (and itself ends in a browser assertion).
      fetch(`${BASE}/api/v1/access/${token}/request-fresh-code`, { method: 'POST' }).catch(() => {});
      enterManualEnrol(undefined, token);
      return;
    }

    const url = new URL(`${BASE}/auth/desktop-verify`);
    url.searchParams.set('email', email);

    let openFailed = false;
    try {
      await openUrl(url.toString());
    } catch (err) {
      console.warn('[reauth] openUrl failed:', err);
      openFailed = true;
    }

    setReauth({ token, email, url: url.toString(), openFailed });
    setMode("reauth_wait");
  }

  // Enter the manual enrolment-code screen. Resets the completion guard so
  // a fresh enrolment isn't blocked by a previous one in the same session.
  // An optional prefillEmail (from a CODE_REQUIRED response) pre-fills the
  // email field so the recipient can't fat-finger a mismatching address.
  function enterManualEnrol(prefillEmail?: string, token?: string, cold?: boolean, retryPasskey?: () => void, codeSent?: boolean) {
    enrolCompletedRef.current = false;
    setEnrolPrefill(typeof prefillEmail === "string" ? prefillEmail : null);
    setEnrolToken(typeof token === "string" ? token : null);
    // Cold sign-in when explicitly requested, or implicitly whenever we have
    // neither a prefilled email nor a token (a bare idle sign-in).
    setEnrolCold(cold ?? (!prefillEmail && !token));
    // Only the cancel path passes a retry; every other entry clears it so the
    // "Sign in with your passkey" button appears ONLY where a passkey exists.
    setEnrolRetry(() => retryPasskey ?? null);
    // CODE_REQUIRED entries pass codeSent=true — the server already emailed the
    // code, so skip the "Email me a code" gate (don't invite a duplicate).
    setEnrolCodeSent(!!codeSent);
    setMode("enrol");
  }

  // Self-heal for a stale session (2026-07-31). The server rejected our session
  // because THIS device's enrolment is gone — the passkey behind it was revoked
  // or removed (ENROLMENT_INVALID), or the token is no longer valid. Instead of
  // dead-ending on an error, drop the dead session and replay the open, which
  // routes to fresh enrolment (no session → registration-token → rt). Bounded so
  // a persistent rejection can't loop. NOTE: genuine wrong-account
  // (RECIPIENT_MISMATCH) never reaches here — it stays on the WrongAccount path.
  function handleSessionInvalid() {
    const params = viewerParams;
    if (!params) { setMode("idle"); return; }
    const same  = sessionHealRef.current.token === params.token;
    const count = (same ? sessionHealRef.current.count : 0) + 1;
    sessionHealRef.current = { token: params.token, count };
    setViewerParams(null);
    setMode("idle");
    if (count > 1) {
      // Already re-enrolled once for this file and it STILL failed — stop, don't
      // loop. Full clear so the next manual open starts clean.
      clearAllRecipientState();
      return;
    }
    // Keep the bound email so re-enrol stays the same recipient; drop the session.
    clearSessionTokenOnly();
    openLinkRef.current?.(params);
  }

  // Phase 3 — idle-screen "Sign back in" for an enrolled recipient whose
  // session expired. Native passkey assertion (fast path for iCloud/Hello);
  // on success we open any pending file. Cross-vault passkeys can't sign in
  // natively AND there's no access token on the bare idle screen to drive the
  // browser reauth-status poll, so we return a clear message pointing them to
  // their email link (which does have the token → full Phase 2 browser reauth).
  // Browser re-sign-in for no-authenticator Windows machines (2026-09-09):
  // mint a nonce, run the ceremony in the system browser, poll for the
  // session the server parked on the verified nonce. Full ceremony, single
  // use, 5-min TTL — no gate weakened.
  async function browserIdleSignIn(email: string): Promise<boolean> {
    try {
      const startRes = await fetch(`${BASE}/api/v1/recipient-passkeys/idle-signin/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      const startJson = startRes.ok ? await startRes.json() : null;
      const nonce = startJson?.nonce as string | undefined;
      if (!nonce) return false;

      await openUrl(`${BASE}/auth/desktop-verify?email=${encodeURIComponent(email)}&nonce=${encodeURIComponent(nonce)}`);

      // Wait for the next tick OR for this window to come back to the front,
      // whichever happens first. Returning from the browser IS the signal that
      // the ceremony finished, so the session gets claimed immediately instead
      // of after up to another full tick. Listeners are always torn down, so a
      // long sign-in can't leak handlers.
      const waitOrFocus = (ms: number) => new Promise<void>(resolve => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          window.removeEventListener("focus", onFocus);
          document.removeEventListener("visibilitychange", onVisible);
          resolve();
        };
        const timer = setTimeout(finish, ms);
        const onFocus = () => finish();
        const onVisible = () => { if (document.visibilityState === "visible") finish(); };
        window.addEventListener("focus", onFocus);
        document.addEventListener("visibilitychange", onVisible);
      });

      const deadline = Date.now() + 3 * 60_000;
      let waitMs = 2500;
      while (Date.now() < deadline) {
        await waitOrFocus(waitMs);
        try {
          const res = await fetch(`${BASE}/api/v1/recipient-passkeys/idle-signin/claim`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ nonce }),
          });
          // 429 → back off rather than poll straight through it. Hammering a
          // sliding-window limiter keeps it saturated, which is exactly how a
          // completed ceremony ended up never being claimed (2026-09-10).
          if (res.status === 429) {
            const retryAfter = Number(res.headers.get("Retry-After")) || 0;
            waitMs = Math.min(Math.max(retryAfter * 1000, waitMs * 2), 15_000);
            continue;
          }
          waitMs = 2500;   // healthy response — back to a responsive cadence
          const j = res.ok ? await res.json() : null;
          if (j?.status === "ok" && j.session_token) {
            saveRecipientSession({
              email:     j.email ?? email,
              token:     j.session_token,
              passkeyId: j.passkey_id ?? "",
              expiresIn: Number(j.expires_in) || 72 * 60 * 60,
            });
            return true;
          }
          if (j?.status === "expired") return false;
        } catch { /* transient — keep polling until the deadline */ }
      }
      return false;
    } catch {
      return false;
    }
  }

  async function handleIdleSignIn(): Promise<{ ok: boolean; message?: string }> {
    const s = getRecipientSession();
    if (!s?.email) return { ok: false, message: "No enrolled identity on this device." };
    try {
      // No-Hello guard (2026-09-08): skip the doomed USB-key dialog. Since
      // 2026-09-09 this is no longer a dead end — the browser runs the full
      // passkey ceremony at the real RP origin and hands the session back
      // via a single-use nonce (idle-signin start → /auth/desktop-verify →
      // claim). Approved: Windows-no-authenticator machines ONLY; macOS and
      // Hello-equipped Windows keep the native ceremony below.
      const plat = await invoke<string>("get_platform").catch(() => "unknown");
      if (plat === "windows" && !(await invoke<boolean>("biometric_available").catch(() => true))) {
        const got = await browserIdleSignIn(s.email);
        if (!got) {
          return {
            ok: false,
            message: "Verification didn't complete. Try again — or open a file from your email; it signs you in as it opens.",
          };
        }
        // fall through to the shared signed-in tail below
      } else {
        await authenticatePasskey({ email: s.email }); // saves the session on success
      }
    } catch {
      return {
        ok: false,
        message: "This device can't sign you in from here. Open a file from your email or the web Inbox — it'll sign you in as it opens.",
      };
    }
    recordBiometric();
    // Open a pending file if the recipient has one; otherwise stay on idle
    // (the card re-renders as an active session).
    const token = getActiveSessionToken();
    if (token) {
      try {
        const r = await fetch(`${BASE}/api/v1/recipient/pending-opens`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const data = r.ok ? await r.json() : null;
        const first = data?.pending?.[0] as { access_token: string } | undefined;
        if (first?.access_token) {
          openLinkRef.current?.({
            token: first.access_token, sig: null, env: null, present: false, coview: null, rt: null,
          });
        }
      } catch { /* best-effort — signed in either way */ }
    }
    return { ok: true };
  }

  // Update the ref every render so deferred callbacks call the
  // latest openLink (with current appLocked / lastBiometricAt).
  openLinkRef.current = openLink;

  // Replay any deep-link buffered while app-level lock was active.
  // openLink() above stashes params into pendingLinkRef when
  // appLocked is true; we re-fire openLink once the LockScreen
  // dismisses (locked → false). pendingLinkRef is ALSO used by the
  // enrolment flow (different cause, same buffering pattern) —
  // completeEnrolment handles that branch.
  useEffect(() => {
    debugLog('coview', 'lock-replay effect fired', {
      appLocked,
      lockInitialised,
      hasPending: !!pendingLinkRef.current,
      pendingCoview: pendingLinkRef.current?.coview?.slice(0,8) ?? null,
      hasSession: !!getActiveSessionToken(),
      lastBiometricAt,
    });
    if (!lockInitialised) return;
    if (appLocked) return;
    const replay = pendingLinkRef.current;
    if (!replay) return;
    // Always re-run openLink with the buffered params. It handles all
    // three cases itself:
    //   - has session                → mount the viewer
    //   - no session, recipient link → kick off the auto-enrolment
    //                                  flow (request fresh code →
    //                                  setMode('enrol'))
    //   - present=true               → per-file biometric → viewer
    //
    // Previously this effect short-circuited when getActiveSessionToken
    // returned null, which trapped first-time recipients (or any
    // recipient with an expired session) on the IdleScreen — openLink
    // had stashed pendingLinkRef during !lockInitialised, lock-replay
    // bailed because no session, and the enrolment branch inside
    // openLink never ran. completeEnrolment's pendingLinkRef = null
    // before it re-runs openLink already prevents the racing-with-
    // completeEnrolment scenario the old guard was guarding against.
    pendingLinkRef.current = null;
    debugLog('coview', 'lock-replay → openLink');
    openLink(replay);
    // openLink is intentionally not a useCallback — capturing here
    // for replay is fine, no stale-closure risk because openLink
    // reads lastBiometricAt at call time from the LockContext.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appLocked, lockInitialised]);

  // Auto-resume after a sender approval granted while away. Cold-
  // start path: recipient has a valid session, no deep-link being
  // processed, no buffered link from the lock replay. Check the
  // server for any approved-but-unviewed pending_approvals and
  // open the most recent one automatically. Mirrors the recipient
  // email "your access was approved" — they relaunch the app and
  // the file is just there.
  const autoResumedRef = useRef(false);
  useEffect(() => {
    if (autoResumedRef.current) return;
    if (!lockInitialised || appLocked) return;
    if (pendingLinkRef.current) return; // a deep-link is already being handled
    if (mode !== "idle") return;        // already in viewer or enrol
    const session = getActiveSessionToken();
    if (!session) return;
    autoResumedRef.current = true;

    fetch(`${BASE}/api/v1/recipient/pending-opens`, {
      headers: { Authorization: `Bearer ${session}` },
    })
      .then(r => r.ok ? r.json() : null)
      .then(data => {
        const first = data?.pending?.[0] as
          | { access_token: string; file_name: string }
          | undefined;
        if (!first) return;
        openLinkRef.current?.({
          token:   first.access_token,
          sig:     null,
          env:     null,
          present: false,
          coview:  null,
          rt:      null,
        });
      })
      .catch(() => {});
  }, [lockInitialised, appLocked, mode]);
  // back into us with onComplete (used if the future native AS bridge
  // is ever implemented inline) or (b) the aspisfile://enrol-complete
  // deep-link arriving from the browser-redirect enrolment (Path B,
  // active path today). Reads the buffered link from the ref so
  // closure staleness in the once-only deep-link useEffect doesn't
  // matter.
  function completeEnrolment() {
    // Dedup — the aspisfile:// deep link and the enrol-status poll can
    // both report completion; only the first should replay the link.
    if (enrolCompletedRef.current) return;
    enrolCompletedRef.current = true;
    const replay = pendingLinkRef.current;
    pendingLinkRef.current = null;
    debugLog('coview', 'completeEnrolment', {
      hasReplay: !!replay,
      replayCoview: replay?.coview?.slice(0,8) ?? null,
      replayToken: replay?.token?.slice(0,8) ?? null,
    });
    if (replay) {
      // The user just finished a WebAuthn ceremony in the browser
      // (Path B). Bump lastBiometricAt so the per-file biometric gate
      // in openLink() dedups instead of firing a second native Touch
      // ID prompt. Same proof of presence — no reason to re-prompt
      // within seconds.
      recordBiometric();
      // Route via openLinkRef so we get the LATEST openLink closure
      // (with current lockInitialised, lastBiometricAt). Direct
      // openLink(replay) here captures the mount-time closure of the
      // deep-link useEffect that invokes us — at mount, lockInitialised
      // was false, so the call would just re-stash.
      openLinkRef.current?.(replay);
      return;
    }
    debugLog('coview', 'completeEnrolment no replay → setMode(idle)');
    setMode("idle");
  }

  // Dev/test toggle for the Phase B .afs render path. Release builds have
  // no devtools, so the localStorage flag can't be set from a console —
  // Cmd/Ctrl+Shift+A flips it + reloads. Capture phase so viewer key
  // handlers don't swallow it. (Harmless in prod; does nothing unless used.)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.code === "KeyA") {
        e.preventDefault();
        const on = toggleAfsRender();
        // eslint-disable-next-line no-alert
        window.alert(`AspisFile: .afs render ${on ? "ENABLED" : "disabled"} — reloading`);
        window.location.reload();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // Track Supabase session presence so SetupModal renders only when
  // the recipient is actually signed in. Phase A+ recipients are
  // passkey-enrolled via lib/passkey.ts; older sender-side sign-ins
  // (QR pair / signin) also produce a Supabase session.
  useEffect(() => {
    supabase.auth.getSession().then(({ data: { session } }) => setHasSession(!!session));
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      setHasSession(!!session);
    });
    return () => subscription.unsubscribe();
  }, []);

  useEffect(() => {
    let cancelled = false;

    // Cold-start URL: pull directly from the plugin instead of relying on the
    // Rust side's emit racing the React mount. on_open_url events fired during
    // app setup arrive before this listener is registered and are lost.
    getCurrent()
      .then(async (urls) => {
        debugLog('coview', 'getCurrent resolved', { urls: urls?.map(u => String(u).slice(0,80)) });
        if (cancelled || !urls || urls.length === 0) return;
        // Explicit sign-out just reloaded us — do NOT auto-reopen the launch
        // file (that re-authenticates you as the account you just left). Land
        // on a clean cold sign-in (email field) so you can sign in as any email.
        if (signedOutRef.current) {
          debugLog('coview', 'getCurrent: suppressed launch replay after sign-out');
          await bringWindowToFront();
          enterManualEnrol(undefined, undefined, true);
          return;
        }
        // Surface the window before any URL processing — gives the
        // browser-side detection a deterministic focus-shift to read.
        await bringWindowToFront();
        // Path B browser-redirect enrolment returning back to us with
        // a fresh session token. Save + complete enrolment + replay
        // any buffered share-link.
        if (tryHandleEnrolComplete(urls[0])) { debugLog('coview', 'getCurrent: matched enrol-complete'); completeEnrolment(); return; }
        { const sc = tryParseSetupCodeHandoff(urls[0]); if (sc) { debugLog('coview', 'getCurrent: matched setup-code'); const ew = enrolWaitRef.current; enterManualEnrol(sc.email ?? ew?.email ?? undefined, ew?.token); return; } }
        if (await tryHandleOAuthCallback(urls[0])) return;
        const params = extractFromUrl(await resolveTrackingUrl(urls[0]));
        if (params) { debugLog('coview', 'getCurrent → openLink', { coview: params.coview?.slice(0,8) ?? null }); openLinkRef.current?.(params); }
      })
      .catch(() => {});

    // Legacy launch-arg path — opening via `aspisfile-desktop ?url=...`
    const launchParams = checkLaunchArgs();
    if (launchParams) openLink(launchParams);

    // Runtime URL deliveries — when the app is already running and a new
    // aspisfile:// URL arrives, the plugin invokes this callback. Same
    // window-focus dance as cold-start: surface before processing.
    const unlistenDeepLinkPromise = onOpenUrl(async (urls) => {
      debugLog('coview', 'onOpenUrl', { urls: urls.map(u => String(u).slice(0,80)) });
      if (cancelled || urls.length === 0) return;
      await bringWindowToFront();
      if (tryHandleEnrolComplete(urls[0])) { debugLog('coview', 'onOpenUrl: matched enrol-complete'); completeEnrolment(); return; }
      { const sc = tryParseSetupCodeHandoff(urls[0]); if (sc) { debugLog('coview', 'onOpenUrl: matched setup-code'); const ew = enrolWaitRef.current; enterManualEnrol(sc.email ?? ew?.email ?? undefined, ew?.token); return; } }
      if (await tryHandleOAuthCallback(urls[0])) return;
      const params = extractFromUrl(await resolveTrackingUrl(urls[0]));
      if (params) { debugLog('coview', 'onOpenUrl → openLink', { coview: params.coview?.slice(0,8) ?? null }); openLinkRef.current?.(params); }
    });

    // Phase A close-out — .afs file double-click runtime handler. Only
    // the warm-start path is here; cold-start drain lives in its own
    // useEffect below so it can wait for LockProvider initialisation.
    // Routes through openLinkRef so a lock state change between mount
    // and event delivery doesn't trip a stale-closure read.
    const unlistenFile = listen<AfsLink>("open-afs-link", async (event) => {
      const link = event.payload;
      if (!link || link.v !== 1 || link.type !== "aspisfile-link" || !link.token) return;
      await bringWindowToFront();
      openLinkRef.current?.({
        token:   link.token,
        sig:     link.sig ?? null,
        env:     link.env ?? null,
        present: false,
        coview:  null,
        rt:      null,
      });
    });

    return () => {
      cancelled = true;
      unlistenDeepLinkPromise.then((f) => f()).catch(() => {});
      unlistenFile.then((f) => f()).catch(() => {});
    };
  }, []);

  // Cold-start .afs drain — gated on LockProvider init so we don't
  // race against the cold-start lock decision. Sequence on cold-start
  // for an enrolled recipient:
  //   1. App mounts → locked=false (initialised=false hides real value)
  //   2. LockProvider's init() resolves → setLocked(true) + setInitialised(true)
  //   3. User Touch IDs the LockScreen → locked=false
  //   4. THIS effect now sees lockInitialised && !appLocked → drains
  //   5. openLinkRef.current() sees fresh state (biometric just recorded,
  //      so the per-file gate skips its own prompt) → setMode("viewer")
  // If no cold-start lock applies, lockInitialised flips true with
  // appLocked already false → drains immediately. drainedAfsRef
  // guards against re-draining on subsequent lock cycles.
  useEffect(() => {
    if (drainedAfsRef.current) return;
    // Explicit sign-out: consume the guard but skip the drain, so a just-signed-
    // out user doesn't get the launch .afs auto-reopened over the cold sign-in.
    if (signedOutRef.current) { drainedAfsRef.current = true; return; }
    if (!lockInitialised || appLocked) return;
    drainedAfsRef.current = true;
    invoke<AfsLink | null>("take_pending_afs")
      .then(async (link) => {
        if (!link || link.v !== 1 || link.type !== "aspisfile-link" || !link.token) return;
        await bringWindowToFront();
        openLinkRef.current?.({
          token:   link.token,
          sig:     link.sig ?? null,
          env:     link.env ?? null,
          present: false,
          coview:  null,
          rt:      null,
        });
      })
      .catch(() => {});
  }, [lockInitialised, appLocked]);

  if (mode === "viewer" && viewerParams) {
    return (
      <>
        <SecureViewer
          // key forces a clean unmount + remount when a new deep link arrives
          // while the viewer is already open. Without this, React reuses the
          // existing SecureViewer instance and a stale startedRef would
          // prevent the new session from starting — the viewer would render
          // the new file metadata but stay stuck on the AuthLoadingScreen.
          key={viewerParams.token}
          token={viewerParams.token}
          sig={viewerParams.sig}
          env={viewerParams.env}
          onClose={() => { setMode("idle"); setViewerParams(null); }}
          present={viewerParams.present}
          placeFields={viewerParams.fields}
          coviewSessionId={viewerParams.coview}
          onSessionInvalid={handleSessionInvalid}
        />
        {/* Phase 1 Day 9 — setup modal blocks the viewer until the
            recipient picks a lock mechanism (or skips). Mounts only
            once per session because markSetupComplete persists to
            localStorage. */}
        {hasSession && !setupComplete && <SetupModal />}
      </>
    );
  }

  if (mode === "wrong_account" && wrongAccount) {
    return (
      <WrongAccountScreen
        fileRecipient={wrongAccount.fileRecipient}
        boundEmail={wrongAccount.boundEmail}
        onSwitch={async () => {
          // Deliberate identity switch: drop the current recipient identity
          // entirely, then replay the link as a fresh viewer so it re-enrols
          // / re-authenticates as the file's recipient.
          const replay = wrongAccount.params;
          clearAllRecipientState();
          try { await supabase.auth.signOut({ scope: "local" }); } catch { /* best-effort */ }
          setWrongAccount(null);
          setMode("idle");
          openLinkRef.current?.(replay);
        }}
        onCancel={() => { setWrongAccount(null); setMode("idle"); }}
      />
    );
  }

  if (mode === "reauth_wait" && reauth) {
    return (
      <ReauthWaitingScreen
        token={reauth.token}
        email={reauth.email}
        verifyUrl={reauth.url}
        openFailed={reauth.openFailed}
        onComplete={completeEnrolment}
        onCancel={() => { pendingLinkRef.current = null; setReauth(null); setMode("idle"); }}
      />
    );
  }

  if (mode === "enrol_wait" && enrolWait) {
    return (
      <EnrolmentWaitingScreen
        rt={enrolWait.rt}
        email={enrolWait.email}
        enrolUrl={enrolWait.url}
        openFailed={enrolWait.openFailed}
        startError={enrolWait.startError}
        onComplete={completeEnrolment}
        onCancel={() => { pendingLinkRef.current = null; setEnrolWait(null); setMode("idle"); }}
        onEnterCode={() => enterManualEnrol(enrolWait.email ?? undefined, enrolWait.token)}
      />
    );
  }

  if (mode === "enrol") {
    return (
      <SignInScreen
        // Pre-fill the email when we arrived here from a file (CODE_REQUIRED, or
        // the browser-enrolment fallback) so the recipient can't enter an address
        // that won't match the code; the token powers the "Email me a code" action.
        initialEmail={enrolPrefill ?? undefined}
        token={enrolToken ?? undefined}
        coldSignIn={enrolCold}
        // CODE_REQUIRED: the code was already auto-emailed — skip the gate and
        // show "enter the code we sent you" directly.
        initialCodeSent={enrolCodeSent}
        // Layer B: one-tap "Sign in with your passkey" retry — set ONLY when we
        // arrived here from a cancelled native sheet (enrolRetry); undefined
        // otherwise, so the button never shows on code-required / idle entries.
        onRetryPasskey={enrolRetry ?? undefined}
        // Path B: onComplete is only fired if a future inline-enrolment
        // implementation triggers it. With the browser-redirect path
        // currently active, the aspisfile://enrol-complete deep-link
        // handler is what reaches completeEnrolment(). Wire both to
        // the same function so future swap-back is a no-op.
        onComplete={completeEnrolment}
        onCancel={() => {
          pendingLinkRef.current = null;
          setMode("idle");
        }}
      />
    );
  }

  return (
    <>
      <IdleScreen
        onLink={(url) => { const p = extractFromUrl(url); if (p) openLink(p); }}
        onEnrol={(cold?: boolean) => enterManualEnrol(undefined, undefined, cold ?? true)}
        onSignIn={handleIdleSignIn}
        // `coview` carries a live presentation the home banner offered: the
        // viewer's auto-join effect needs the session id, otherwise Join would
        // merely open the document and leave the recipient outside the session.
        onOpenToken={(token, coview) => openLinkRef.current?.({ token, sig: null, env: null, present: false, coview: coview ?? null, rt: null })}
      />
      {busy && <BusyOverlay message={busy} />}
    </>
  );
}

// #7 — full-screen "working" overlay shown over the IdleScreen home while a
// link is being processed. Matches the minimal dark viewer theme: no icon, a
// quiet ring spinner, one line of copy.
function BusyOverlay({ message }: { message: string }) {
  return (
    <div
      style={{
        position: "fixed", inset: 0, zIndex: 50,
        display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 18,
        background: "rgba(15,23,42,0.94)",
        fontFamily: "-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif",
      }}
    >
      <div
        style={{
          width: 26, height: 26, borderRadius: "50%",
          border: "2px solid #334155", borderTopColor: "#7DB1E8",
          animation: "aspis-spin 0.8s linear infinite",
        }}
      />
      <p style={{ fontSize: 13, color: "#94A3B8", margin: 0 }}>{message}</p>
      <style>{`@keyframes aspis-spin { to { transform: rotate(360deg); } }`}</style>
    </div>
  );
}

// App-level LockScreen overlay. LockContext defaults locked=true on
// cold-start if the user has any enrolled credential (sender
// setupComplete or Phase A+ recipient session token). Renders ABOVE
// AppContent so the user can't reach IdleScreen / viewer until they
// prove presence via Touch ID / Windows Hello.
//
// SecureViewer has its own internal LockScreen for the per-file
// idle-timeout lock (60s blur via useLockGuard). That's separate and
// continues to work — but it only fires when a file is actively
// being viewed.
function AppWithLockOverlay() {
  const { locked, unlock } = useLock();
  // DebugOverlay is wired and ready but hidden by default. To turn on
  // for cross-platform / cross-user testing, open devtools and run:
  //   localStorage.setItem('aspisfile_debug_overlay', '1'); location.reload();
  // To turn off again: localStorage.removeItem('aspisfile_debug_overlay').
  // Keep the import + debugLog call sites in source — no rebuild needed
  // to flip the flag during a live test session.
  const showDebug = (() => {
    try { return localStorage.getItem('aspisfile_debug_overlay') === '1'; }
    catch { return false; }
  })();
  return (
    <>
      <AppContent />
      {/* Update nag — app-level so it's seen regardless of how the viewer was
          entered (a recipient who always double-clicks a .afs may never sit on
          IdleScreen). Hidden while locked so it can't sit over the Touch ID /
          Windows Hello prompt, and never blocking: a recipient opening a
          document must always be able to dismiss it and carry on. */}
      {!locked && <UpdateBanner />}
      {locked && <LockScreen onUnlock={unlock} />}
      {showDebug && <DebugOverlay />}
    </>
  );
}

export default function App() {
  return (
    <LockProvider>
      <AppWithLockOverlay />
    </LockProvider>
  );
}
