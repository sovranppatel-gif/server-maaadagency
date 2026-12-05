import { env } from "./env.js";
import { logger } from "./logger.js";

let cachedInitError = null;
let cachedApp = null;
let appInitialization = null;
let cachedAuth = null;
let cachedMessaging = null;
let cachedFirestore = null;

function isFirebaseEnabled() {
  return (env.firebaseFcmEnabled && env.fcmNotificationsEnabled) || env.firebaseChatEnabled;
}

function recordInitializationError(err, service) {
  cachedInitError = err instanceof Error ? err.message : `Firebase ${service} initialization failed`;
  logger.warn(`Firebase ${service} unavailable`, { error: cachedInitError });
}

/**
 * Imports Firebase Admin only when credentials and at least one feature flag are enabled.
 */
export async function getFirebaseApp() {
  if (!env.firebaseServiceAccountConfigured || !isFirebaseEnabled()) return null;
  if (cachedApp) return cachedApp;
  if (appInitialization) return appInitialization;

  appInitialization = (async () => {
    try {
      const { cert, getApps, initializeApp } = await import("firebase-admin/app");
      const existing = getApps();
      cachedApp = existing[0] || initializeApp({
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
      recordInitializationError(err, "Admin");
      return null;
    } finally {
      appInitialization = null;
    }
  })();

  return appInitialization;
}

export async function getFirebaseAuth() {
  if (!env.firebaseChatEnabled) return null;
  if (cachedAuth) return cachedAuth;
  const app = await getFirebaseApp();
  if (!app) return null;

  try {
    const { getAuth } = await import("firebase-admin/auth");
    cachedAuth = getAuth(app);
    return cachedAuth;
  } catch (err) {
    recordInitializationError(err, "Auth");
    return null;
  }
}

export async function getFirebaseMessaging() {
  if (!env.firebaseFcmEnabled || !env.fcmNotificationsEnabled) return null;
  if (cachedMessaging) return cachedMessaging;
  const app = await getFirebaseApp();
  if (!app) return null;

  try {
    const { getMessaging } = await import("firebase-admin/messaging");
    cachedMessaging = getMessaging(app);
    return cachedMessaging;
  } catch (err) {
    recordInitializationError(err, "Messaging");
    return null;
  }
}

export async function getFirestoreDb() {
  if (!env.firebaseChatEnabled) return null;
  if (cachedFirestore) return cachedFirestore;
  const app = await getFirebaseApp();
  if (!app) return null;

  try {
    const { getFirestore } = await import("firebase-admin/firestore");
    cachedFirestore = getFirestore(app);
    return cachedFirestore;
  } catch (err) {
    recordInitializationError(err, "Firestore");
    return null;
  }
}

export function getFirebaseStatus() {
  const adminConfigured = env.firebaseServiceAccountConfigured;
  const fcmEnabled = env.firebaseFcmEnabled && env.fcmNotificationsEnabled;
  const chatEnabled = env.firebaseChatEnabled;
  const enabled = adminConfigured && (fcmEnabled || chatEnabled);
  return {
    projectId: env.firebaseProjectId || "",
    adminConfigured,
    configured: adminConfigured,
    enabled,
    initialized: Boolean(cachedApp),
    fcmEnabled,
    fcmReady: Boolean(cachedMessaging),
    chatEnabled,
    chatReady: Boolean(cachedFirestore),
    authReady: Boolean(cachedAuth),
    reason: !adminConfigured
      ? "Firebase service account is not configured"
      : !enabled
        ? "Firebase feature flags are disabled"
        : cachedInitError,
    initError: cachedInitError || (!adminConfigured ? "Service account key not configured" : null),
  };
}
