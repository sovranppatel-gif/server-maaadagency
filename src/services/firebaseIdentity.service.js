import { getFirebaseAuth, getFirebaseStatus } from "../config/firebase.js";
import { User } from "../models/User.js";

export function firebaseUidForUser(userId) {
  return `crm_${String(userId)}`;
}

export async function createFirebaseCustomToken(userDoc) {
  const status = getFirebaseStatus();
  if (!status.adminConfigured || !status.chatEnabled) {
    return {
      configured: false,
      firebaseToken: null,
      uid: firebaseUidForUser(userDoc._id || userDoc.id),
      reason: status.reason || "Firebase chat integration is not enabled",
    };
  }
  const auth = await getFirebaseAuth();
  if (!auth) {
    return {
      configured: false,
      firebaseToken: null,
      uid: firebaseUidForUser(userDoc._id || userDoc.id),
      reason: getFirebaseStatus().reason || "Firebase authentication is unavailable",
    };
  }

  const uid = firebaseUidForUser(userDoc._id || userDoc.id);
  const claims = {
    crmRole: userDoc.role,
    crmUserId: String(userDoc._id || userDoc.id),
    crmEmployeeId: userDoc.employee ? String(userDoc.employee) : null,
    crmActive: Boolean(userDoc.isActive),
  };

  try {
    await auth
      .updateUser(uid, {
        disabled: !userDoc.isActive,
        displayName: userDoc.name || undefined,
      })
      .catch(async (err) => {
        if (err?.code === "auth/user-not-found") {
          await auth.createUser({
            uid,
            displayName: userDoc.name || "CRM User",
            disabled: !userDoc.isActive,
          });
        }
      });

    await auth.setCustomUserClaims(uid, claims);
    const firebaseToken = await auth.createCustomToken(uid, claims);
    return {
      configured: true,
      firebaseToken,
      uid,
      claims,
    };
  } catch (err) {
    return {
      configured: false,
      firebaseToken: null,
      uid,
      reason: err?.message || "Failed to mint Firebase custom token",
    };
  }
}

export async function revokeFirebaseTokens(userId) {
  const auth = await getFirebaseAuth();
  if (!auth || !userId) return { revoked: false, reason: "Firebase Admin SDK not active" };

  const uid = firebaseUidForUser(userId);
  try {
    const user = await User.findById(userId).select("role employee isActive").lean();
    await auth.revokeRefreshTokens(uid).catch(() => {});
    if (user) {
      await auth
        .setCustomUserClaims(uid, {
          crmRole: user.role,
          crmUserId: String(userId),
          crmEmployeeId: user.employee ? String(user.employee) : null,
          crmActive: Boolean(user.isActive),
        })
        .catch(() => {});
      await auth.updateUser(uid, { disabled: !user.isActive }).catch(() => {});
    }
    return { revoked: true };
  } catch (err) {
    return { revoked: false, reason: err?.message || "Unable to revoke Firebase tokens" };
  }
}
