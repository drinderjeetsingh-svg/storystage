// src/lib/firebase.ts
import { initializeApp, type FirebaseOptions } from "firebase/app";
import {
  getToken,
  initializeAppCheck,
  ReCaptchaEnterpriseProvider,
  type AppCheck,
} from "firebase/app-check";
import { getAI, GoogleAIBackend } from "firebase/ai";

declare global {
  interface Window {
    FIREBASE_APPCHECK_DEBUG_TOKEN?: boolean | string;
  }
}

const firebaseConfig: FirebaseOptions = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
};

export const firebaseApp = initializeApp(firebaseConfig);

let appCheckInstance: AppCheck | null = null;

export function initStoryStageAppCheck(): AppCheck | null {
  if (appCheckInstance) return appCheckInstance;

  const siteKey = import.meta.env.VITE_RECAPTCHA_V3_SITE_KEY;
  if (!siteKey) {
    console.warn("App Check skipped: VITE_RECAPTCHA_V3_SITE_KEY is not set.");
    return null;
  }

  // Never ship debug tokens in production builds.
  if (import.meta.env.DEV) {
    self.FIREBASE_APPCHECK_DEBUG_TOKEN = true;
  }

  appCheckInstance = initializeAppCheck(firebaseApp, {
    provider: new ReCaptchaEnterpriseProvider(siteKey),
    isTokenAutoRefreshEnabled: true,
  });

  return appCheckInstance;
}

// Initialize App Check before issuing Firebase AI Logic calls.
initStoryStageAppCheck();

export class AppCheckTokenError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "AppCheckTokenError";
  }
}

function formatAppCheckErrorMessage(err: unknown): string {
  const errorObj =
    typeof err === "object" && err !== null
      ? (err as {
          code?: unknown;
          message?: unknown;
          customData?: { httpStatus?: unknown };
        })
      : null;

  const code = typeof errorObj?.code === "string" ? errorObj.code : "";
  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof errorObj?.message === "string"
        ? errorObj.message
        : String(err);
  const lowerMessage = rawMessage.toLowerCase();
  const httpStatus =
    typeof errorObj?.customData?.httpStatus === "number"
      ? errorObj.customData.httpStatus
      : /\b403\b/.test(rawMessage)
        ? 403
        : /\b400\b/.test(rawMessage)
          ? 400
          : null;

  if (
    import.meta.env.DEV &&
    (httpStatus === 403 || lowerMessage.includes("exchangedebugtoken"))
  ) {
    return "App Check localhost debug token is not safelisted (403). Register the debug token printed by Firebase App Check in the browser console under Firebase Console → App Check → Apps → Manage debug tokens.";
  }

  if (
    code === "appCheck/fetch-network-error" ||
    code === "appCheck/exchange-timeout" ||
    lowerMessage.includes("failed to fetch") ||
    lowerMessage.includes("network") ||
    lowerMessage.includes("enterprise.js")
  ) {
    return "App Check could not reach reCAPTCHA or Firebase App Check. Check your network and make sure ad blockers or Safari content blockers are not blocking google.com/recaptcha/enterprise.js or gstatic.com/recaptcha.";
  }

  if (
    code === "appCheck/recaptcha-error" ||
    code === "appCheck/fetch-status-error" ||
    code === "appCheck/initial-throttle" ||
    code === "appCheck/throttled" ||
    httpStatus === 400 ||
    httpStatus === 403
  ) {
    const statusLabel = httpStatus ? ` (HTTP ${httpStatus})` : "";
    const projectLabel = firebaseConfig.projectId || "this Firebase project";
    return `App Check token exchange failed${statusLabel}. Check that the reCAPTCHA Enterprise site key is score-based (not checkbox), exists in project ${projectLabel}, allows this domain, and that recaptcha/enterprise.js is not blocked by an ad or content blocker.`;
  }

  return `App Check failed to mint a verification token: ${rawMessage}`;
}

/** Rejects as soon as the signal aborts, leaving the work to finish unheard. */
function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () =>
      reject(new DOMException("Request aborted.", "AbortError"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

export async function assertAppCheckReady(signal?: AbortSignal): Promise<void> {
  if (!appCheckInstance) {
    throw new AppCheckTokenError(
      "App Check is not configured (missing reCAPTCHA site key)."
    );
  }

  try {
    // With reCAPTCHA blocked this can take a minute, so let Cancel cut it short.
    await untilAborted(getToken(appCheckInstance, false), signal);
  } catch (err) {
    if (signal?.aborted) throw err;
    console.error("[StoryStage AppCheck]", err);
    throw new AppCheckTokenError(formatAppCheckErrorMessage(err), err);
  }
}

// Uses the Gemini Developer API backend (eligible for Spark free tier).
export const ai = getAI(firebaseApp, {
  backend: new GoogleAIBackend(),
});

export const GEMINI_MODEL = import.meta.env.VITE_GEMINI_MODEL || "gemini-3.8-flash";
