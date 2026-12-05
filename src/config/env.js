const required = (name, fallback = null) => {
  const v = process.env[name];
  if (v !== undefined && v !== "") return v;
  if (fallback !== null) return fallback;
  throw new Error(`Missing required environment variable: ${name}`);
};

const isRealFirebaseSecret = (value) => {
  const trimmed = String(value || "").trim();
  return Boolean(trimmed) && ![/^YOUR_/i, /ROTATED_PRIVATE_KEY/i, /CHANGE_ME/i, /^placeholder$/i]
    .some((pattern) => pattern.test(trimmed));
};
const firebaseProjectId = process.env.FIREBASE_PROJECT_ID || "";
const firebaseClientEmail = process.env.FIREBASE_CLIENT_EMAIL || "";
const firebasePrivateKey = (process.env.FIREBASE_PRIVATE_KEY || "").replace(/\\n/g, "\n");
const firebaseServiceAccountConfigured =
  isRealFirebaseSecret(firebaseProjectId) &&
  isRealFirebaseSecret(firebaseClientEmail) &&
  isRealFirebaseSecret(firebasePrivateKey) &&
  firebasePrivateKey.includes("BEGIN PRIVATE KEY");
const isEnabled = (value) => String(value ?? "false").toLowerCase() === "true";
const firebaseFcmEnabled = firebaseServiceAccountConfigured &&
  isEnabled(process.env.FIREBASE_FCM_ENABLED ?? process.env.FCM_NOTIFICATIONS_ENABLED);
const fcmNotificationsEnabled = firebaseServiceAccountConfigured &&
  isEnabled(process.env.FCM_NOTIFICATIONS_ENABLED ?? process.env.FIREBASE_FCM_ENABLED);

const isProduction = process.env.NODE_ENV === "production";
const jwtAccessSecret = required(
  "JWT_ACCESS_SECRET",
  isProduction ? null : "dev-only-change-me-use-strong-secret-in-production"
);
const jwtRefreshSecret = required(
  "JWT_REFRESH_SECRET",
  isProduction ? null : "dev-only-change-me-use-strong-secret-in-production"
);
const containsSecretPlaceholder = (value) => /[<>]|your_|change-me|placeholder/i.test(value);
if (isProduction && (
  jwtAccessSecret.length < 32 ||
  jwtRefreshSecret.length < 32 ||
  jwtAccessSecret === jwtRefreshSecret ||
  containsSecretPlaceholder(jwtAccessSecret) ||
  containsSecretPlaceholder(jwtRefreshSecret)
)) {
  throw new Error("Production JWT secrets must be distinct random values of at least 32 characters");
}

export const env = {
  port: Number(process.env.PORT) || 5000,
  nodeEnv: process.env.NODE_ENV || "development",
  mongoUri: required("MONGO_URI", "mongodb://127.0.0.1:27017/maaadagency"),
  clientOrigin: process.env.CLIENT_ORIGIN || "http://localhost:3000",

  jwtAccessSecret,
  jwtRefreshSecret,
  jwtAccessExpiresIn: process.env.JWT_ACCESS_EXPIRES_IN || "15m",
  jwtRefreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || "7d",

  seedAdminEmail: (process.env.SEED_ADMIN_EMAIL || "admin@maaadagency.com").toLowerCase().trim(),
  seedAdminPassword: process.env.SEED_ADMIN_PASSWORD || "",

  whatsappApiVersion: process.env.WHATSAPP_API_VERSION || "v21.0",
  whatsappPhoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || "",
  whatsappBusinessAccountId: process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || "",
  whatsappAccessToken: process.env.WHATSAPP_ACCESS_TOKEN || "",
  whatsappVerifyToken: process.env.WHATSAPP_VERIFY_TOKEN || "",
  whatsappAppSecret: process.env.WHATSAPP_APP_SECRET || "",
  whatsappDryRun: String(process.env.WHATSAPP_DRY_RUN || "true").toLowerCase() === "true",

  uploadDir: process.env.UPLOAD_DIR || "uploads",
  maxUploadMb: Number(process.env.MAX_UPLOAD_MB) || 15,

  // Smart auto-reply. AI_ENABLED=false keeps the purely rule-based bot.
  aiEnabled: String(process.env.AI_ENABLED || "false").toLowerCase() === "true",
  aiProvider: (process.env.AI_PROVIDER || "anthropic").toLowerCase().trim(),
  aiApiKey: process.env.AI_API_KEY || "",
  aiModel: process.env.AI_MODEL || "claude-opus-5",
  aiEffort: process.env.AI_EFFORT ?? "low",
  aiConfidenceThreshold: clampUnit(process.env.AI_CONFIDENCE_THRESHOLD, 0.75),
  aiContextMessages: Math.max(1, Number(process.env.AI_CONTEXT_MESSAGES) || 10),
  aiTimeoutMs: Math.max(1000, Number(process.env.AI_TIMEOUT_MS) || 8000),

  // Firebase stays disabled unless a real service account and feature flag are both present.
  firebaseProjectId,
  firebaseClientEmail,
  firebasePrivateKey,
  firebaseServiceAccountConfigured,
  firebaseFcmEnabled,
  fcmNotificationsEnabled,
  firebaseChatEnabled: firebaseServiceAccountConfigured && isEnabled(process.env.FIREBASE_CHAT_ENABLED),

  // Email delivery — Nodemailer SMTP only (configuration-disabled until SMTP credentials are set).
  emailProvider: (process.env.EMAIL_PROVIDER || "smtp").toLowerCase().trim(),
  emailFromName: process.env.EMAIL_FROM_NAME || "MAAAD Agency",
  emailFromAddress: (process.env.EMAIL_FROM_ADDRESS || process.env.EMAIL_FROM || "").trim().toLowerCase(),
  emailReplyTo: (process.env.EMAIL_REPLY_TO || process.env.EMAIL_FROM_ADDRESS || process.env.EMAIL_FROM || "").trim().toLowerCase(),
  smtpHost: (process.env.SMTP_HOST || "").trim(),
  smtpPort: Number(process.env.SMTP_PORT) || 465,
  smtpSecure:
    process.env.SMTP_SECURE !== undefined
      ? String(process.env.SMTP_SECURE).toLowerCase() === "true"
      : (Number(process.env.SMTP_PORT) || 465) === 465,
  smtpUser: (process.env.SMTP_USER || "").trim(),
  smtpPass: process.env.SMTP_PASS || "",
  emailWebhookSecret: process.env.EMAIL_WEBHOOK_SECRET || "",

  // OTP / password reset
  otpExpiryMinutes: Math.max(1, Number(process.env.OTP_EXPIRY_MINUTES || process.env.EMAIL_OTP_TTL_MINUTES) || 10),
  otpMaxAttempts: Math.max(1, Number(process.env.OTP_MAX_ATTEMPTS) || 5),
  otpResendCooldownSeconds: Math.max(15, Number(process.env.OTP_RESEND_COOLDOWN_SECONDS) || 60),
  resetTokenExpiryMinutes: Math.max(5, Number(process.env.RESET_TOKEN_EXPIRY_MINUTES || process.env.PASSWORD_RESET_TOKEN_TTL_MINUTES) || 15),

  // Communication automation
  emailAutomationEnabled: String(process.env.EMAIL_AUTOMATION_ENABLED || "false").toLowerCase() === "true",
  workProgressEmailMode: (process.env.WORK_PROGRESS_EMAIL_MODE || "MILESTONE").toUpperCase().trim(),
  paymentRemindersEnabled: String(process.env.PAYMENT_REMINDERS_ENABLED || "false").toLowerCase() === "true",

  // Scheduled cron jobs
  cronSecret: process.env.CRON_SECRET || "",
};

function clampUnit(raw, fallback) {
  const n = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : fallback;
}

export const isProd = env.nodeEnv === "production";
export const isDev = env.nodeEnv === "development";

export const whatsappConfigured = Boolean(
  env.whatsappPhoneNumberId && env.whatsappAccessToken && !env.whatsappDryRun
);
