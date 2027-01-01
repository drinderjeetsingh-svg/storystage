// src/lib/firebase.ts
import { initializeApp, type FirebaseOptions } from "firebase/app";
import {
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

// Uses the Gemini Developer API backend (eligible for Spark free tier).
export const ai = getAI(firebaseApp, {
  backend: new GoogleAIBackend(),
});

export const GEMINI_MODEL = import.meta.env.VITE_GEMINI_MODEL || "gemini-3.8-flash";
