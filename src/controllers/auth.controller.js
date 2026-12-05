import crypto from "crypto";
import { User } from "../models/User.js";
import { Employee } from "../models/Employee.js";
import { OtpVerification } from "../models/OtpVerification.js";
import { DeviceToken } from "../models/DeviceToken.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess, sendCreated } from "../utils/apiResponse.js";
import { signAccessToken, signRefreshToken, verifyAccessToken, verifyRefreshToken } from "../utils/jwt.js";
import { hashCredentialToken } from "../utils/credentialToken.js";
import { env, isProd } from "../config/env.js";
import { createFirebaseCustomToken, revokeFirebaseTokens } from "../services/firebaseIdentity.service.js";
import { deactivateUserDeviceTokens } from "../services/firebaseMessaging.service.js";
import { enqueueEmailJob } from "../services/emailQueue.service.js";
import { logger } from "../config/logger.js";

const REFRESH_COOKIE = "refreshToken";
const ADMIN_REFRESH_COOKIE = "adminRefreshToken";
const EMPLOYEE_REFRESH_COOKIE = "empRefreshToken";

const cookieOptions = {
  httpOnly: true,
  secure: isProd,
  sameSite: isProd ? "strict" : "lax",
  path: "/api/auth",
  maxAge: 7 * 24 * 60 * 60 * 1000,
};

function requestPortal(req) {
  const header = req.get("X-Portal")?.trim().toLowerCase();
  if (header === "admin" || header === "employee") return header;
  return null;
}

function cookieNameForRole(role) {
  return role === "EMPLOYEE" ? EMPLOYEE_REFRESH_COOKIE : ADMIN_REFRESH_COOKIE;
}

function resolveRefreshToken(req, portal) {
  if (req.body?.refreshToken) return req.body.refreshToken;
  if (portal === "employee") return req.cookies?.[EMPLOYEE_REFRESH_COOKIE] || null;
  if (portal === "admin") return req.cookies?.[ADMIN_REFRESH_COOKIE] || null;
  return (
    req.cookies?.[REFRESH_COOKIE] ||
    req.cookies?.[ADMIN_REFRESH_COOKIE] ||
    req.cookies?.[EMPLOYEE_REFRESH_COOKIE] ||
    null
  );
}

/** Shapes a user for the dashboard's AdminUser type. */
function presentUser(user) {
  return {
    id: String(user._id),
    name: user.name,
    email: user.email,
    role: user.role,
    avatarColor: user.avatarColor,
    employeeId: user.employee ? String(user.employee._id ?? user.employee) : undefined,
  };
}

/** POST /api/auth/login */
export const login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;

  const user = await User.findOne({ email: email.toLowerCase() })
    .select("+passwordHash +tokenVersion")
    .populate("employee", "isActive");
  // Same message for unknown email and wrong password: no account enumeration.
  if (!user || !user.passwordHash || !(await user.verifyPassword(password))) {
    throw ApiError.unauthorized("Invalid email or password");
  }
  if (!user.isActive) throw ApiError.forbidden("This account has been deactivated");
  if (user.role === "EMPLOYEE") {
    if (!user.employee) {
      const linkedEmployee = await Employee.findOne({ loginAccountId: user._id }).select("isActive");
      if (linkedEmployee) user.employee = linkedEmployee;
    }
    if (!user.employee || !user.employee.isActive) {
      throw ApiError.forbidden("This employee account is inactive");
    }
  }

  user.lastLoginAt = new Date();
  await user.save();

  const accessToken = signAccessToken(user);
  const refreshToken = signRefreshToken(user, user.tokenVersion);
  const portal = requestPortal(req);

  // Store separate HttpOnly refresh cookies for Admin vs Employee portals so both
  // can remain signed in simultaneously inside the same browser. Keep the legacy
  // cookie only for non-browser API callers that omit X-Portal.
  res.cookie(cookieNameForRole(user.role), refreshToken, cookieOptions);
  if (portal) {
    res.clearCookie(REFRESH_COOKIE, { ...cookieOptions, maxAge: undefined });
  } else {
    res.cookie(REFRESH_COOKIE, refreshToken, cookieOptions);
  }
  return sendSuccess(res, { user: presentUser(user), accessToken, refreshToken });
});

/** POST /api/auth/register (MASTER_ADMIN only) */
export const register = asyncHandler(async (req, res) => {
  const { name, email, password, role } = req.body;
  if ((role ?? "ADMIN") !== "ADMIN") {
    throw ApiError.forbidden("Employee login accounts must be created through the employee invitation flow");
  }

  if (await User.exists({ email: email.toLowerCase() })) {
    throw ApiError.conflict("An account with this email already exists");
  }

  const user = await User.create({
    name,
    email,
    role: role ?? "ADMIN",
    passwordHash: await User.hashPassword(password),
  });

  return sendCreated(res, presentUser(user));
});

/** POST /api/auth/refresh */
export const refresh = asyncHandler(async (req, res) => {
  const portal = requestPortal(req);
  const token = resolveRefreshToken(req, portal);
  if (!token) throw ApiError.unauthorized("Refresh token missing");

  let payload;
  try {
    payload = verifyRefreshToken(token);
  } catch {
    throw ApiError.unauthorized("Refresh token is invalid or expired");
  }

  const user = await User.findById(payload.sub)
    .select("+tokenVersion")
    .populate("employee", "isActive");
  if (!user || !user.isActive) throw ApiError.unauthorized("Account is no longer active");
  if (user.role === "EMPLOYEE") {
    if (!user.employee) {
      const linkedEmployee = await Employee.findOne({ loginAccountId: user._id }).select("isActive");
      if (linkedEmployee) user.employee = linkedEmployee;
    }
    if (!user.employee || !user.employee.isActive) {
      throw ApiError.unauthorized("Employee account is no longer active");
    }
  }
  // Bumping tokenVersion (logout-all / password change) invalidates old tokens.
  if ((payload.v ?? 0) !== user.tokenVersion) throw ApiError.unauthorized("Session has been revoked");

  const accessToken = signAccessToken(user);
  return sendSuccess(res, { accessToken, user: presentUser(user) });
});

/** GET /api/auth/me */
export const me = asyncHandler(async (req, res) => {
  const user = req.user;
  const employeeId = user.employee?._id ?? user.employee;
  const employee = employeeId ? await Employee.findById(employeeId).lean() : null;
  return sendSuccess(res, { ...presentUser(user), employee });
});

/** POST /api/auth/logout */
export const logout = asyncHandler(async (req, res) => {
  const portal = requestPortal(req);
  const clearOpts = { ...cookieOptions, maxAge: undefined };
  if (portal === "employee") {
    res.clearCookie(EMPLOYEE_REFRESH_COOKIE, clearOpts);
  } else if (portal === "admin") {
    res.clearCookie(ADMIN_REFRESH_COOKIE, clearOpts);
    res.clearCookie(REFRESH_COOKIE, clearOpts);
  } else {
    res.clearCookie(REFRESH_COOKIE, clearOpts);
    res.clearCookie(ADMIN_REFRESH_COOKIE, clearOpts);
    res.clearCookie(EMPLOYEE_REFRESH_COOKIE, clearOpts);
  }

  const deviceToken = req.body?.deviceToken ? String(req.body.deviceToken).trim() : "";
  if (deviceToken) {
    await DeviceToken.updateMany(
      { token: deviceToken },
      { $set: { isActive: false, invalidatedAt: new Date() } }
    ).catch(() => {});
  }

  const authHeader = req.headers.authorization || "";
  if (authHeader.startsWith("Bearer ")) {
    try {
      const payload = verifyAccessToken(authHeader.slice(7));
      if (payload?.sub) {
        await revokeFirebaseTokens(payload.sub);
      }
    } catch {
      // Expired token on logout is non-fatal.
    }
  }

  return sendSuccess(res, { message: "Logged out" });
});

/** POST /api/auth/change-password — revokes every existing session. */
export const changePassword = asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body;

  const user = await User.findById(req.user._id).select("+passwordHash +tokenVersion");
  if (!(await user.verifyPassword(currentPassword))) {
    throw ApiError.badRequest("Current password is incorrect");
  }

  user.passwordHash = await User.hashPassword(newPassword);
  user.tokenVersion += 1;
  await user.save();

  await Promise.all([
    deactivateUserDeviceTokens(user._id),
    revokeFirebaseTokens(user._id),
  ]).catch(() => {});

  res.clearCookie(cookieNameForRole(user.role), { ...cookieOptions, maxAge: undefined });
  res.clearCookie(REFRESH_COOKIE, { ...cookieOptions, maxAge: undefined });
  return sendSuccess(res, { message: "Password updated. Please sign in again." });
});

/** POST /api/auth/employee-setup — consumes an invitation or reset link once. */
export const completeEmployeeCredentialSetup = asyncHandler(async (req, res) => {
  const { token, password } = req.body;
  const tokenHash = hashCredentialToken(token);
  const now = new Date();
  const user = await User.findOne({
    credentialSetupTokenHash: tokenHash,
    credentialSetupExpiresAt: { $gt: now },
    credentialSetupPurpose: { $in: ["INVITATION", "PASSWORD_RESET"] },
    role: "EMPLOYEE",
  }).select("+credentialSetupTokenHash +credentialSetupExpiresAt +credentialSetupPurpose +tokenVersion");

  if (!user) throw ApiError.badRequest("This setup link is invalid or expired");
  const employee = await Employee.findById(user.employee).select("isActive");
  if (!employee?.isActive) throw ApiError.forbidden("This employee profile is inactive");

  const passwordHash = await User.hashPassword(password);
  const invitation = user.credentialSetupPurpose === "INVITATION";
  const update = {
    $set: {
      passwordHash,
      isActive: invitation ? employee.isActive : Boolean(user.isActive && employee.isActive),
      tokenVersion: (user.tokenVersion ?? 0) + 1,
    },
    $unset: {
      credentialSetupTokenHash: 1,
      credentialSetupExpiresAt: 1,
      credentialSetupPurpose: 1,
    },
  };
  const consumed = await User.updateOne(
    {
      _id: user._id,
      credentialSetupTokenHash: tokenHash,
      credentialSetupExpiresAt: { $gt: now },
    },
    update
  );
  if (consumed.modifiedCount !== 1) throw ApiError.badRequest("This setup link is invalid or expired");

  await Promise.all([
    deactivateUserDeviceTokens(user._id),
    revokeFirebaseTokens(user._id),
  ]).catch(() => {});

  return sendSuccess(res, { message: "Password set. You can now sign in." });
});

function hashOtpSecret(value) {
  return crypto
    .createHmac("sha256", env.jwtAccessSecret || "otp-fallback-secret")
    .update(String(value))
    .digest("hex");
}

function safeEqualHex(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/** POST /api/auth/forgot-password/request-otp */
export const requestEmployeeForgotPasswordOtp = asyncHandler(async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const neutralMessage =
    "If an active Employee account matches this email, a 6-digit verification OTP has been dispatched.";

  const user = await User.findOne({ email, role: "EMPLOYEE", isActive: true })
    .populate("employee", "isActive name")
    .lean();

  if (!user || !user.employee?.isActive) {
    return sendSuccess(res, { message: neutralMessage });
  }

  const latestOtp = await OtpVerification.findOne({ email, purpose: "PASSWORD_RESET" })
    .sort({ createdAt: -1 })
    .lean();

  if (latestOtp) {
    const elapsedSeconds = (Date.now() - new Date(latestOtp.createdAt).getTime()) / 1000;
    if (elapsedSeconds < env.otpResendCooldownSeconds) {
      return sendSuccess(res, { message: neutralMessage });
    }
  }

  const otpCode = String(crypto.randomInt(100000, 1000000));
  const now = new Date();
  const expiresAt = new Date(now.getTime() + env.otpExpiryMinutes * 60 * 1000);

  await OtpVerification.updateMany(
    { email, purpose: "PASSWORD_RESET", usedAt: null },
    { $set: { usedAt: now } }
  );

  await OtpVerification.create({
    userId: user._id,
    email,
    purpose: "PASSWORD_RESET",
    otpHash: hashOtpSecret(`${email}:${otpCode}`),
    attempts: 0,
    maxAttempts: env.otpMaxAttempts,
    expiresAt,
    requestedIp: req.ip || "",
  });

  const jobRes = await enqueueEmailJob({
    templateKey: "PASSWORD_RESET_OTP",
    recipientEmail: email,
    recipientName: user.name || user.employee?.name || "Team Member",
    variables: {
      recipientName: user.name || user.employee?.name || "Team Member",
      otpCode,
      expiryMinutes: String(env.otpExpiryMinutes),
    },
    category: "SECURITY",
    relatedModel: "User",
    relatedId: user._id,
    relatedCode: email,
    createdByName: "Password Reset Flow",
    processImmediately: true,
  });

  if (jobRes?.job?.status === "FAILED") {
    logger.warn("Employee password reset OTP email failed to dispatch", {
      email,
      reason: jobRes.job.lastError,
    });
  }

  return sendSuccess(res, { message: neutralMessage });
});

/** POST /api/auth/forgot-password/verify-otp */
export const verifyEmployeeForgotPasswordOtp = asyncHandler(async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const otp = String(req.body.otp || "").trim();
  const now = new Date();

  const record = await OtpVerification.findOne({
    email,
    purpose: "PASSWORD_RESET",
    usedAt: null,
  })
    .sort({ createdAt: -1 })
    .select("+otpHash");

  if (!record || record.expiresAt <= now) {
    throw ApiError.badRequest("OTP is invalid or has expired. Please request a new code.");
  }

  if (record.attempts >= record.maxAttempts) {
    record.usedAt = now;
    await record.save();
    throw ApiError.tooManyRequests("Too many incorrect OTP attempts. Please request a new code.");
  }

  const candidateHash = hashOtpSecret(`${email}:${otp}`);
  if (!safeEqualHex(record.otpHash, candidateHash)) {
    record.attempts += 1;
    if (record.attempts >= record.maxAttempts) {
      record.usedAt = now;
    }
    await record.save();
    throw ApiError.badRequest("Invalid verification code. Please check and try again.");
  }

  const rawResetToken = crypto.randomBytes(32).toString("hex");
  record.usedAt = now;
  record.resetTokenHash = hashOtpSecret(`${email}:reset:${rawResetToken}`);
  record.resetTokenExpiresAt = new Date(now.getTime() + env.resetTokenExpiryMinutes * 60 * 1000);
  await record.save();

  return sendSuccess(res, {
    verified: true,
    resetToken: rawResetToken,
    expiresInMinutes: env.resetTokenExpiryMinutes,
  });
});

/** POST /api/auth/forgot-password/reset */
export const resetEmployeePasswordWithOtp = asyncHandler(async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const resetToken = String(req.body.resetToken || "").trim();
  const newPassword = String(req.body.newPassword || "");
  const now = new Date();
  const tokenHash = hashOtpSecret(`${email}:reset:${resetToken}`);

  const record = await OtpVerification.findOneAndUpdate(
    {
      email,
      purpose: "PASSWORD_RESET",
      resetTokenHash: tokenHash,
      resetTokenUsedAt: null,
      resetTokenExpiresAt: { $gt: now },
    },
    { $set: { resetTokenUsedAt: now } },
    { new: true }
  );

  if (!record) {
    throw ApiError.badRequest("Reset session is invalid or has expired. Please verify OTP again.");
  }

  const user = await User.findOne({ _id: record.userId, email, role: "EMPLOYEE", isActive: true })
    .select("+tokenVersion");
  if (!user) throw ApiError.forbidden("Employee account is inactive or unavailable");

  const employee = user.employee
    ? await Employee.findById(user.employee).select("isActive").lean()
    : null;
  if (!employee?.isActive) {
    throw ApiError.forbidden("Employee profile is inactive");
  }

  user.passwordHash = await User.hashPassword(newPassword);
  user.tokenVersion = (user.tokenVersion ?? 0) + 1;
  await user.save();

  await Promise.all([
    deactivateUserDeviceTokens(user._id),
    revokeFirebaseTokens(user._id),
  ]).catch(() => {});

  return sendSuccess(res, {
    message: "Password reset successful. You can now log in with your new password.",
  });
});

/** POST /api/auth/firebase-token — Mints scoped Firebase Custom Token for authenticated CRM user. */
export const mintFirebaseToken = asyncHandler(async (req, res) => {
  const result = await createFirebaseCustomToken(req.user);
  if (!result.configured) {
    throw new ApiError(503, "Firebase authentication is unavailable");
  }
  return sendSuccess(res, result);
});
