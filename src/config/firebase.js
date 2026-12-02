import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { getMessaging } from "firebase-admin/messaging";
import { env } from "./env.js";
import { logger } from "./logger.js";

const PLACEHOLDER_PATTERNS = [
  /^YOUR_/i,
  /ROTATED_PRIVATE_KEY/i,
  /CHANGE_ME/i,
  /^placeholder$/i,
];

function isRealSecret(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return false;
  return !PLACEHOLDER_PATTERNS.some((rx) => rx.test(trimmed));
}

function hasValidServiceAccount() {
  return (
    isRealSecret(env.firebaseProjectId) &&
    isRealSecret(env.firebaseClientEmail) &&
    isRealSecret(env.firebasePrivateKey) &&
    env.firebasePrivateKey.includes("BEGIN PRIVATE KEY")
  );
}

let cachedInitError = null;
let cachedApp = null;

/**
 * Returns the Firebase Admin app singleton if configured with a valid service
 * account credential, or null otherwise. Outages/misconfiguration never crash CRM startup.
 */
export function getFirebaseApp() {
  if (cachedApp) return cachedApp;
  if (!hasValidServiceAccount()) return null;

  try {
    const existing = getApps();
    if (existing.length > 0) {
      cachedApp = existing[0];
      return cachedApp;
    }
    cachedApp = initializeApp({
      credential: cert({
        projectId: env.firebaseProjectId,
        clientEmail: env.firebaseClientEmail,
        privateKey: env.firebasePrivateKey,
      }),
      projectId: env.firebaseProjectId,
    });
    cachedInitError = null;
    return cachedApp;
  } catch (err) {
    cachedInitError = err instanceof Error ? err.message : "Firebase Admin initialization failed";
    logger.warn("Firebase Admin unavailable", { error: cachedInitError });
    return null;
  }
}

export function getFirebaseAuth() {
  const app = getFirebaseApp();
  return app ? getAuth(app) : null;
}

export function getFirebaseMessaging() {
  const app = getFirebaseApp();
  return app && env.firebaseFcmEnabled ? getMessaging(app) : null;
}

export function getFirestoreDb() {
  const app = getFirebaseApp();
  return app && env.firebaseChatEnabled ? getFirestore(app) : null;
}

export function getFirebaseStatus() {
  const adminConfigured = hasValidServiceAccount();
  const initialized = adminConfigured && Boolean(getFirebaseApp());
  return {
    projectId: env.firebaseProjectId || "",
    adminConfigured,
    initialized,
    fcmEnabled: env.firebaseFcmEnabled,
    fcmReady: initialized && env.firebaseFcmEnabled,
    chatEnabled: env.firebaseChatEnabled,
    chatReady: initialized && env.firebaseChatEnabled,
    initError: cachedInitError || (!adminConfigured ? "Service account key not configured" : null),
  };
}
