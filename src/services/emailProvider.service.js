import crypto from "crypto";
import nodemailer from "nodemailer";
import { env } from "../config/env.js";
import { Setting } from "../models/Setting.js";

const COMM_CONFIG_KEY = "communication.config";
const SUPPRESSION_KEY = "email.suppressions";

function isPlaceholder(value) {
  if (!value) return true;
  const trimmed = String(value).trim();
  return (
    !trimmed ||
    trimmed.startsWith("YOUR_") ||
    trimmed.includes("YOUR_EMAIL@") ||
    trimmed.includes("CHANGE_ME")
  );
}

export async function getCommunicationConfig() {
  const stored = (await Setting.get(COMM_CONFIG_KEY, {})) || {};
  return {
    emailAutomationEnabled:
      typeof stored.emailAutomationEnabled === "boolean"
        ? stored.emailAutomationEnabled
        : env.emailAutomationEnabled,
    fcmNotificationsEnabled:
      typeof stored.fcmNotificationsEnabled === "boolean"
        ? stored.fcmNotificationsEnabled
        : env.fcmNotificationsEnabled,
    approvalRequiredForScheduled:
      typeof stored.approvalRequiredForScheduled === "boolean"
        ? stored.approvalRequiredForScheduled
        : false,
    senderName: stored.senderName || env.emailFromName || "MAAAD Agency",
    senderEmail: stored.senderEmail || env.emailFromAddress || "",
    replyToEmail: stored.replyToEmail || env.emailReplyTo || env.emailFromAddress || "",
    providerPreference: "smtp",
  };
}

export async function updateCommunicationConfig(patch) {
  const current = await getCommunicationConfig();
  const next = {
    ...current,
    ...(typeof patch.emailAutomationEnabled === "boolean"
      ? { emailAutomationEnabled: patch.emailAutomationEnabled }
      : {}),
    ...(typeof patch.fcmNotificationsEnabled === "boolean"
      ? { fcmNotificationsEnabled: patch.fcmNotificationsEnabled }
      : {}),
    ...(typeof patch.approvalRequiredForScheduled === "boolean"
      ? { approvalRequiredForScheduled: patch.approvalRequiredForScheduled }
      : {}),
    ...(patch.senderName ? { senderName: String(patch.senderName).trim() } : {}),
    ...(patch.senderEmail ? { senderEmail: String(patch.senderEmail).trim().toLowerCase() } : {}),
    ...(typeof patch.replyToEmail === "string"
      ? { replyToEmail: patch.replyToEmail.trim().toLowerCase() }
      : {}),
    providerPreference: "smtp",
  };
  await Setting.put(COMM_CONFIG_KEY, next);
  return next;
}

export async function getEmailProviderStatus() {
  const config = await getCommunicationConfig();
  const effectiveSenderEmail = config.senderEmail || env.emailFromAddress || "";
  const effectiveReplyTo = config.replyToEmail || effectiveSenderEmail;
  const providerIsSmtp = !env.emailProvider || env.emailProvider === "smtp";
  const hasSmtpHost = !isPlaceholder(env.smtpHost);
  const hasSmtpPort = Number.isInteger(env.smtpPort) && env.smtpPort > 0 && env.smtpPort <= 65535;
  const hasSmtpUser = !isPlaceholder(env.smtpUser);
  const hasSmtpPass = !isPlaceholder(env.smtpPass);
  const hasSenderEmail = !isPlaceholder(effectiveSenderEmail);

  const smtpConfigured = providerIsSmtp && hasSmtpHost && hasSmtpPort && hasSmtpUser && hasSmtpPass && hasSenderEmail;
  const senderMatchesSmtpUser = Boolean(
    hasSmtpUser &&
    hasSenderEmail &&
    effectiveSenderEmail.toLowerCase() === env.smtpUser.toLowerCase()
  );

  let reason = "";
  if (!providerIsSmtp) {
    reason = "SMTP Not Configured (EMAIL_PROVIDER must be set to smtp)";
  } else if (!smtpConfigured) {
    reason = "SMTP Not Configured";
  }

  return {
    configured: smtpConfigured,
    activeProvider: "smtp",
    providerPreference: "smtp",
    smtpConfigured,
    smtpHost: hasSmtpHost ? env.smtpHost : "",
    smtpPort: env.smtpPort,
    smtpSecure: Boolean(env.smtpSecure),
    smtpUser: hasSmtpUser ? env.smtpUser : "",
    passwordConfigured: hasSmtpPass,
    senderMatchesSmtpUser,
    senderName: config.senderName,
    senderEmail: effectiveSenderEmail,
    replyToEmail: effectiveReplyTo,
    webhookSecretConfigured: !isPlaceholder(env.emailWebhookSecret),
    reason,
  };
}

export async function listEmailSuppressions() {
  const list = await Setting.get(SUPPRESSION_KEY, []);
  return Array.isArray(list) ? list : [];
}

export async function isRecipientSuppressed(email) {
  if (!email) return { suppressed: true, reason: "Missing email address" };
  const target = String(email).trim().toLowerCase();
  const list = await listEmailSuppressions();
  const hit = list.find((entry) => entry?.email === target);
  if (!hit) return { suppressed: false, reason: "" };
  return { suppressed: true, reason: hit.reason || "Unsubscribed or bounced" };
}

export async function addEmailSuppression({ email, reason = "OPT_OUT", source = "manual" }) {
  const target = String(email || "").trim().toLowerCase();
  if (!target) return [];
  const list = await listEmailSuppressions();
  const filtered = list.filter((entry) => entry?.email !== target);
  filtered.unshift({
    email: target,
    reason,
    source,
    updatedAt: new Date().toISOString(),
  });
  await Setting.put(SUPPRESSION_KEY, filtered.slice(0, 2000));
  return filtered;
}

export async function removeEmailSuppression(email) {
  const target = String(email || "").trim().toLowerCase();
  const list = await listEmailSuppressions();
  const next = list.filter((entry) => entry?.email !== target);
  await Setting.put(SUPPRESSION_KEY, next);
  return next;
}

/**
 * Send email exclusively through authenticated Nodemailer SMTP with strict TLS verification.
 * Never fabricates delivery/success when SMTP credentials are missing, and marks SMTP relay
 * responses as SMTP_ACCEPTED rather than claiming final recipient delivery.
 */
export async function sendTransactionalEmail({
  to,
  subject,
  html,
  text,
  replyTo,
  attachments = [],
}) {
  const status = await getEmailProviderStatus();
  if (!status.configured) {
    return {
      ok: false,
      provider: "smtp",
      code: "EMAIL_NOT_CONFIGURED",
      error: status.reason || "SMTP Not Configured",
    };
  }

  const isGmailHost = /gmail\.com|googlemail\.com/i.test(env.smtpHost);
  if (isGmailHost && !status.senderMatchesSmtpUser) {
    return {
      ok: false,
      provider: "smtp",
      code: "SMTP_SENDER_UNAUTHORIZED",
      error: "EMAIL_FROM_ADDRESS must match the authenticated SMTP_USER Gmail mailbox.",
    };
  }

  const fromHeader = `${status.senderName} <${status.senderEmail}>`;
  const effectiveReplyTo = replyTo || status.replyToEmail || undefined;

  try {
    const transporter = nodemailer.createTransport({
      host: env.smtpHost,
      port: env.smtpPort,
      secure: env.smtpSecure,
      requireTLS: !env.smtpSecure,
      tls: {
        rejectUnauthorized: true,
        minVersion: "TLSv1.2",
      },
      auth: {
        user: env.smtpUser,
        pass: env.smtpPass,
      },
    });

    const info = await transporter.sendMail({
      from: fromHeader,
      to,
      subject,
      html,
      text,
      ...(effectiveReplyTo ? { replyTo: effectiveReplyTo } : {}),
      ...(attachments.length > 0
        ? {
            attachments: attachments.map((att) => ({
              filename: att.filename,
              content: att.content,
              contentType: att.contentType || "application/pdf",
            })),
          }
        : {}),
    });

    const acceptedCount = Array.isArray(info?.accepted) ? info.accepted.length : 0;
    const rejectedCount = Array.isArray(info?.rejected) ? info.rejected.length : 0;
    if (acceptedCount === 0 || (rejectedCount > 0 && acceptedCount === 0)) {
      return {
        ok: false,
        provider: "smtp",
        code: "SMTP_REJECTED",
        error: "SMTP relay rejected the recipient address.",
      };
    }

    return {
      ok: true,
      provider: "smtp",
      providerMessageId: info?.messageId || "",
      deliveryEvent: "SMTP_ACCEPTED",
      deliveryNote: "Accepted by SMTP server (recipient delivery unverified)",
    };
  } catch (err) {
    return {
      ok: false,
      provider: "smtp",
      code: "SMTP_ERROR",
      error: err?.message || "SMTP submission failed",
    };
  }
}

export function verifyEmailWebhookSignature(signatureHeader, rawBody) {
  if (isPlaceholder(env.emailWebhookSecret)) return false;
  if (!signatureHeader || !rawBody) return false;
  const expected = crypto
    .createHmac("sha256", env.emailWebhookSecret)
    .update(rawBody)
    .digest("hex");
  const provided = String(signatureHeader).replace(/^sha256=/i, "").trim();
  if (expected.length !== provided.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided));
}
