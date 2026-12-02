import { Notification } from "../models/Notification.js";
import { DeviceToken } from "../models/DeviceToken.js";
import { User } from "../models/User.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { buildMeta, getPagination } from "../utils/query.js";
import { q } from "../middleware/validate.js";

/** Notifications addressed to this user plus agency-wide broadcasts. */
function audienceFilter(req) {
  if (req.user?.role === "EMPLOYEE") return { userId: req.user._id };
  return { $or: [{ userId: null }, { userId: req.user?._id }] };
}

/** GET /api/notifications */
export const listNotifications = asyncHandler(async (req, res) => {
  const query = q(req);
  const { page, limit, skip } = getPagination(query, { defaultLimit: 30 });

  const filter = audienceFilter(req);
  if (query.category && query.category !== "All") filter.category = query.category;
  if (query.unreadOnly === "true") filter.read = false;

  const [items, total, unread] = await Promise.all([
    Notification.find(filter).sort({ timestamp: -1 }).skip(skip).limit(limit).lean(),
    Notification.countDocuments(filter),
    Notification.countDocuments({ ...audienceFilter(req), read: false }),
  ]);

  return sendSuccess(
    res,
    items.map((doc) => ({ ...doc, id: String(doc._id), _id: undefined })),
    { meta: { ...buildMeta({ page, limit, total }), unread } }
  );
});

/** GET /api/notifications/unread-count */
export const unreadCount = asyncHandler(async (req, res) => {
  const count = await Notification.countDocuments({ ...audienceFilter(req), read: false });
  return sendSuccess(res, { unread: count });
});

/** PATCH /api/notifications/:id/read */
export const markRead = asyncHandler(async (req, res) => {
  const read = req.body?.read ?? true;
  const notification = await Notification.findOneAndUpdate(
    { _id: req.params.id, ...audienceFilter(req) },
    { read },
    { new: true }
  );
  if (!notification) throw ApiError.notFound("Notification not found");
  return sendSuccess(res, notification.toJSON());
});

/** PATCH /api/notifications/read-all */
export const markAllRead = asyncHandler(async (req, res) => {
  const result = await Notification.updateMany({ ...audienceFilter(req), read: false }, { read: true });
  return sendSuccess(res, { updated: result.modifiedCount ?? 0 });
});

/** DELETE /api/notifications/:id */
export const deleteNotification = asyncHandler(async (req, res) => {
  const notification = await Notification.findOneAndDelete({ _id: req.params.id, ...audienceFilter(req) });
  if (!notification) throw ApiError.notFound("Notification not found");
  return sendSuccess(res, { id: String(notification._id), deleted: true });
});

/** POST /api/notifications/devices */
export const registerDevice = asyncHandler(async (req, res) => {
  const { token, platform = "WEB", deviceLabel = "Web Browser" } = req.body;
  const userAgent = String(req.get("User-Agent") || "").slice(0, 300);

  const doc = await DeviceToken.findOneAndUpdate(
    { token },
    {
      $set: {
        userId: req.user._id,
        role: req.user.role,
        employeeId: req.user.employee || undefined,
        platform,
        deviceLabel,
        userAgent,
        isActive: true,
        lastSeenAt: new Date(),
        invalidatedAt: undefined,
      },
    },
    { upsert: true, new: true }
  );

  return sendSuccess(res, doc.toJSON());
});

/** DELETE /api/notifications/devices */
export const unregisterDevice = asyncHandler(async (req, res) => {
  const { token } = req.body;
  await DeviceToken.updateMany(
    { token, userId: req.user._id },
    { $set: { isActive: false, invalidatedAt: new Date() } }
  );
  return sendSuccess(res, { unregistered: true });
});

/** GET /api/notifications/preferences */
export const getNotificationPreferences = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user._id).select("notificationPreferences").lean();
  const activeDevices = await DeviceToken.countDocuments({ userId: req.user._id, isActive: true });
  return sendSuccess(res, {
    preferences: user?.notificationPreferences || {
      inApp: true,
      push: true,
      email: true,
      mutedEvents: [],
    },
    activeDevices,
  });
});

/** PATCH /api/notifications/preferences */
export const updateNotificationPreferences = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user._id).select("notificationPreferences");
  if (!user) throw ApiError.notFound("User not found");
  const current = user.notificationPreferences || {
    inApp: true,
    push: true,
    email: true,
    mutedEvents: [],
  };
  user.notificationPreferences = {
    inApp: req.body.inApp ?? current.inApp ?? true,
    push: req.body.push ?? current.push ?? true,
    email: req.body.email ?? current.email ?? true,
    mutedEvents: Array.isArray(req.body.mutedEvents) ? req.body.mutedEvents : current.mutedEvents || [],
  };
  await user.save();
  return sendSuccess(res, { preferences: user.notificationPreferences });
});
