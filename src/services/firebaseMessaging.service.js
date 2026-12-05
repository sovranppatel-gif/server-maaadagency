import { env } from "../config/env.js";
import { getFirebaseMessaging, getFirebaseStatus } from "../config/firebase.js";
import { DeviceToken } from "../models/DeviceToken.js";
import { User } from "../models/User.js";
import { getCommunicationConfig } from "./emailProvider.service.js";

const INVALID_TOKEN_ERRORS = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
  "messaging/invalid-argument",
]);

function isPushAllowedForUser(user, eventKey) {
  if (!user || !user.isActive) return false;
  const prefs = user.notificationPreferences || {};
  if (prefs.push === false) return false;
  if (eventKey && Array.isArray(prefs.mutedEvents) && prefs.mutedEvents.includes(eventKey)) {
    return false;
  }
  return true;
}

export async function deactivateUserDeviceTokens(userId) {
  if (!userId) return;
  await DeviceToken.updateMany(
    { userId, isActive: true },
    { $set: { isActive: false, invalidatedAt: new Date() } }
  );
}

/**
 * Best-effort FCM push fan-out. Never throws and never mutates CRM entities on error.
 */
export async function sendPushToUsers({
  userIds = [],
  roles = [],
  title,
  body = "",
  href = "/",
  eventKey = "",
  data = {},
}) {
  try {
    const config = await getCommunicationConfig();
    if (!env.fcmNotificationsEnabled || config.fcmNotificationsEnabled === false) {
      return { sent: 0, skipped: true, reason: "FCM notifications disabled" };
    }

    const messaging = await getFirebaseMessaging();
    const fbStatus = getFirebaseStatus();
    if (!fbStatus.configured || !messaging) {
      return { sent: 0, skipped: true, reason: fbStatus.reason || "Firebase Admin not configured" };
    }

    const userFilter = { isActive: true };
    const targets = [];
    if (Array.isArray(userIds) && userIds.length > 0) {
      targets.push({ _id: { $in: userIds } });
    }
    if (Array.isArray(roles) && roles.length > 0) {
      targets.push({ role: { $in: roles } });
    }
    if (targets.length === 0) {
      return { sent: 0, skipped: true, reason: "No target users" };
    }
    userFilter.$or = targets;

    const users = await User.find(userFilter).select("_id isActive notificationPreferences").lean();
    const allowedUserIds = users.filter((u) => isPushAllowedForUser(u, eventKey)).map((u) => u._id);
    if (allowedUserIds.length === 0) {
      return { sent: 0, skipped: true, reason: "All target users muted or opted out" };
    }

    const devices = await DeviceToken.find({
      userId: { $in: allowedUserIds },
      isActive: true,
    })
      .select("_id token")
      .lean();

    if (devices.length === 0) {
      return { sent: 0, skipped: true, reason: "No registered device tokens" };
    }

    const safeHref = String(href || "/");
    const safeData = {
      href: safeHref,
      eventKey: String(eventKey || ""),
      ...Object.fromEntries(
        Object.entries(data || {}).map(([k, v]) => [String(k), String(v ?? "")])
      ),
    };

    let sent = 0;
    let failed = 0;
    const staleTokens = [];

    for (let i = 0; i < devices.length; i += 500) {
      const chunk = devices.slice(i, i + 500);
      const tokens = chunk.map((d) => d.token);
      const response = await messaging.sendEachForMulticast({
        tokens,
        notification: {
          title: String(title || "MAAAD Agency CRM").slice(0, 140),
          body: String(body || "").slice(0, 280),
        },
        data: safeData,
        webpush: {
          fcmOptions: {
            link: safeHref,
          },
          notification: {
            title: String(title || "MAAAD Agency CRM").slice(0, 140),
            body: String(body || "").slice(0, 280),
            icon: "/images/logo.png",
          },
        },
      });

      response.responses.forEach((item, idx) => {
        if (item.success) {
          sent += 1;
        } else {
          failed += 1;
          const code = item.error?.code;
          if (code && INVALID_TOKEN_ERRORS.has(code)) {
            staleTokens.push(tokens[idx]);
          }
        }
      });
    }

    if (staleTokens.length > 0) {
      await DeviceToken.updateMany(
        { token: { $in: staleTokens } },
        { $set: { isActive: false, invalidatedAt: new Date() } }
      );
    }

    return { sent, failed, staleRemoved: staleTokens.length };
  } catch (err) {
    return { sent: 0, skipped: true, reason: err?.message || "Push delivery error" };
  }
}
