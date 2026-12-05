import { getFirestoreDb, getFirebaseStatus } from "../config/firebase.js";
import { ChatConversation } from "../models/ChatConversation.js";
import { ChatMessage } from "../models/ChatMessage.js";
import { Employee } from "../models/Employee.js";
import { User } from "../models/User.js";
import { firebaseUidForUser } from "./firebaseIdentity.service.js";
import { notify } from "./notification.service.js";

async function resolveParticipantSummaries({ employeeIds = [], explicitUserIds = [], includeAdmins = true }) {
  const orFilters = [];
  if (includeAdmins) {
    orFilters.push({ role: "MASTER_ADMIN", isActive: true });
  }
  const cleanEmpIds = employeeIds.filter(Boolean);
  if (cleanEmpIds.length > 0) {
    orFilters.push({ employee: { $in: cleanEmpIds }, isActive: true });
  }
  const cleanUserIds = explicitUserIds.filter(Boolean);
  if (cleanUserIds.length > 0) {
    orFilters.push({ _id: { $in: cleanUserIds }, isActive: true });
  }
  if (orFilters.length === 0) return [];

  const users = await User.find({ $or: orFilters })
    .select("_id name role employee isActive")
    .lean();

  const empMap = new Map();
  const empDocs = await Employee.find({
    _id: { $in: users.map((u) => u.employee).filter(Boolean) },
    isActive: true,
  })
    .select("_id role")
    .lean();
  empDocs.forEach((emp) => empMap.set(String(emp._id), emp.role || "Employee"));

  const seen = new Set();
  const list = [];
  for (const user of users) {
    if (!user.isActive) continue;
    const idStr = String(user._id);
    if (seen.has(idStr)) continue;
    seen.add(idStr);
    list.push({
      userId: user._id,
      uid: firebaseUidForUser(user._id),
      name: user.name,
      role: user.role,
      employeeRole: user.employee ? empMap.get(String(user.employee)) || "Employee" : "Master Admin",
    });
  }
  return list;
}

async function mirrorConversationToFirestore(conversation) {
  const db = await getFirestoreDb();
  const status = getFirebaseStatus();
  if (!status.configured || !db || !conversation) return;
  try {
    await db
      .collection("crm_conversations")
      .doc(conversation.roomKey)
      .set(
        {
          roomKey: conversation.roomKey,
          mongoId: String(conversation._id),
          type: conversation.type,
          title: conversation.title,
          leadCode: conversation.leadCode || "",
          workCode: conversation.workCode || "",
          participantUids: conversation.participantUids || [],
          lastMessageAt: conversation.lastMessageAt ? new Date(conversation.lastMessageAt).toISOString() : null,
          lastMessagePreview: conversation.lastMessagePreview || "",
          isActive: Boolean(conversation.isActive),
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );
  } catch {
    // Non-blocking fallback: MongoDB remains canonical if Firestore is unreachable.
  }
}

async function mirrorMessageToFirestore(conversation, message) {
  const db = await getFirestoreDb();
  const status = getFirebaseStatus();
  if (!status.configured || !db || !conversation || !message) return;
  try {
    await db
      .collection("crm_conversations")
      .doc(conversation.roomKey)
      .collection("messages")
      .doc(String(message._id))
      .set({
        id: String(message._id),
        senderUid: message.senderUid,
        senderUserId: String(message.senderUserId),
        senderName: message.senderName,
        senderRole: message.senderRole,
        body: message.body,
        readByUids: message.readByUids || [],
        createdAt: message.createdAt ? new Date(message.createdAt).toISOString() : new Date().toISOString(),
      });
  } catch {
    // Non-blocking fallback
  }
}

export function buildDirectRoomKey(userIdA, userIdB) {
  const pair = [String(userIdA), String(userIdB)].sort();
  return `direct:${pair[0]}:${pair[1]}`;
}

export async function upsertDirectConversation(userAId, userBId, createdBy) {
  const roomKey = buildDirectRoomKey(userAId, userBId);
  const participants = await resolveParticipantSummaries({
    explicitUserIds: [userAId, userBId],
    includeAdmins: false,
  });
  const title = participants.map((p) => p.name).join(" & ") || "Direct Chat";

  const doc = await ChatConversation.findOneAndUpdate(
    { roomKey },
    {
      $setOnInsert: {
        roomKey,
        type: "DIRECT",
        createdBy,
        isActive: true,
      },
      $set: {
        title,
        participantUserIds: participants.map((p) => p.userId),
        participantUids: participants.map((p) => p.uid),
        participantSummary: participants,
      },
    },
    { upsert: true, new: true }
  );

  await mirrorConversationToFirestore(doc);
  return doc;
}

export async function upsertLeadConversation(lead, actorUserId) {
  if (!lead) return null;
  const roomKey = `lead:${String(lead._id)}`;
  const participants = await resolveParticipantSummaries({
    employeeIds: [lead.assignedEmployeeId, lead.createdByEmployeeId],
    includeAdmins: true,
  });

  const doc = await ChatConversation.findOneAndUpdate(
    { roomKey },
    {
      $setOnInsert: {
        roomKey,
        type: "LEAD",
        leadId: lead._id,
        createdBy: actorUserId,
        isActive: true,
      },
      $set: {
        title: `${lead.code || "Lead"} — ${lead.clientName || lead.company || "Discussion"}`,
        leadCode: lead.code || "",
        participantUserIds: participants.map((p) => p.userId),
        participantUids: participants.map((p) => p.uid),
        participantSummary: participants,
      },
    },
    { upsert: true, new: true }
  );

  await mirrorConversationToFirestore(doc);
  return doc;
}

export async function upsertWorkConversation(work, actorUserId) {
  if (!work) return null;
  const roomKey = `work:${String(work._id)}`;
  const participants = await resolveParticipantSummaries({
    employeeIds: [work.employeeId, work.salesEmployeeId],
    includeAdmins: true,
  });

  const doc = await ChatConversation.findOneAndUpdate(
    { roomKey },
    {
      $setOnInsert: {
        roomKey,
        type: "WORK",
        workId: work._id,
        createdBy: actorUserId,
        isActive: true,
      },
      $set: {
        title: `${work.code || "Work"} — ${work.title || work.clientName || "Thread"}`,
        workCode: work.code || "",
        participantUserIds: participants.map((p) => p.userId),
        participantUids: participants.map((p) => p.uid),
        participantSummary: participants,
      },
    },
    { upsert: true, new: true }
  );

  await mirrorConversationToFirestore(doc);
  return doc;
}

export async function postChatMessage({ conversation, user, body, clientMessageId = "" }) {
  if (clientMessageId) {
    const existing = await ChatMessage.findOne({
      conversationId: conversation._id,
      clientMessageId,
    });
    if (existing) {
      return { message: existing, deduplicated: true };
    }
  }

  const senderUid = firebaseUidForUser(user._id);
  const message = await ChatMessage.create({
    conversationId: conversation._id,
    roomKey: conversation.roomKey,
    senderUserId: user._id,
    senderUid,
    senderName: user.name,
    senderRole: user.role,
    body,
    readByUids: [senderUid],
    clientMessageId,
  });

  const preview = String(body).slice(0, 140);
  const unread = conversation.unreadCounts instanceof Map
    ? Object.fromEntries(conversation.unreadCounts.entries())
    : { ...(conversation.unreadCounts || {}) };

  for (const uid of conversation.participantUids || []) {
    if (uid === senderUid) unread[uid] = 0;
    else unread[uid] = Number(unread[uid] || 0) + 1;
  }

  conversation.lastMessageAt = message.createdAt || new Date();
  conversation.lastMessagePreview = `${user.name}: ${preview}`;
  conversation.unreadCounts = unread;
  await conversation.save();

  await Promise.all([
    mirrorConversationToFirestore(conversation),
    mirrorMessageToFirestore(conversation, message),
  ]);

  // Notify recipient participants via existing CRM notifications + FCM push
  const recipients = (conversation.participantSummary || []).filter(
    (p) => String(p.userId) !== String(user._id)
  );
  for (const member of recipients) {
    const href = member.role === "MASTER_ADMIN" ? `/master-admin/chat?room=${conversation.id}` : `/employee/chat?room=${conversation.id}`;
    await notify({
      title: `New message in ${conversation.title}`,
      description: `${user.name}: ${preview}`,
      category: "System",
      href,
      userId: member.userId,
    }).catch(() => {});
  }

  return { message, deduplicated: false };
}

export async function markConversationRead(conversation, userId) {
  const uid = firebaseUidForUser(userId);
  if (conversation.unreadCounts instanceof Map) {
    conversation.unreadCounts.set(uid, 0);
  } else {
    conversation.unreadCounts = { ...(conversation.unreadCounts || {}), [uid]: 0 };
  }
  await conversation.save();
  await ChatMessage.updateMany(
    { conversationId: conversation._id, readByUids: { $ne: uid } },
    { $addToSet: { readByUids: uid } }
  );
  await mirrorConversationToFirestore(conversation);
  return conversation;
}

export async function revokeUserChatAccess(userId) {
  if (!userId) return;
  const uid = firebaseUidForUser(userId);
  const convos = await ChatConversation.find({ participantUserIds: userId });
  for (const convo of convos) {
    convo.participantUserIds = (convo.participantUserIds || []).filter(
      (id) => String(id) !== String(userId)
    );
    convo.participantUids = (convo.participantUids || []).filter((item) => item !== uid);
    convo.participantSummary = (convo.participantSummary || []).filter(
      (item) => String(item.userId) !== String(userId)
    );
    await convo.save();
    await mirrorConversationToFirestore(convo);
  }
}
