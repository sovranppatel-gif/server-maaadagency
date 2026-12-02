import { ChatConversation } from "../models/ChatConversation.js";
import { ChatMessage } from "../models/ChatMessage.js";
import { Employee } from "../models/Employee.js";
import { Lead } from "../models/Lead.js";
import { User } from "../models/User.js";
import { Work } from "../models/Work.js";
import {
  markConversationRead,
  postChatMessage,
  upsertDirectConversation,
  upsertLeadConversation,
  upsertWorkConversation,
} from "../services/firebaseChat.service.js";
import { firebaseUidForUser } from "../services/firebaseIdentity.service.js";
import { ApiError } from "../utils/ApiError.js";
import { sendCreated, sendSuccess } from "../utils/apiResponse.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { byIdOrCode } from "../utils/query.js";

async function resolveEmployee(req) {
  if (req.user?.role !== "EMPLOYEE") return null;
  const empId = req.user.employee?._id || req.user.employee;
  if (empId) {
    const emp = await Employee.findById(empId);
    if (emp) return emp;
  }
  return Employee.findOne({ loginAccountId: req.user._id });
}

function serializeConversation(doc, currentUserId) {
  const uid = firebaseUidForUser(currentUserId);
  const plain = typeof doc.toJSON === "function" ? doc.toJSON() : { ...doc, id: String(doc._id), _id: undefined };
  const mapObj =
    doc.unreadCounts instanceof Map
      ? Object.fromEntries(doc.unreadCounts.entries())
      : doc.unreadCounts || {};
  return {
    ...plain,
    myUid: uid,
    unreadCount: Number(mapObj[uid] || 0),
  };
}

/** GET /api/chat/conversations */
export const listChatConversations = asyncHandler(async (req, res) => {
  const [convos, activeUsers] = await Promise.all([
    ChatConversation.find({
      isActive: true,
      participantUserIds: req.user._id,
    })
      .sort({ lastMessageAt: -1, updatedAt: -1 })
      .limit(100),
    User.find({ isActive: true, _id: { $ne: req.user._id } })
      .select("_id name role employee")
      .sort({ role: 1, name: 1 })
      .lean(),
  ]);

  const peers = activeUsers.map((u) => ({
    userId: String(u._id),
    name: u.name,
    role: u.role,
  }));

  return sendSuccess(res, {
    myUid: firebaseUidForUser(req.user._id),
    conversations: convos.map((c) => serializeConversation(c, req.user._id)),
    peers,
  });
});

/** POST /api/chat/conversations */
export const createOrOpenConversation = asyncHandler(async (req, res) => {
  const { type, targetUserId, leadId, workId } = req.body;
  const employee = await resolveEmployee(req);

  let convo;
  if (type === "DIRECT") {
    if (!targetUserId) throw ApiError.badRequest("targetUserId is required for direct chat");
    const target = await User.findOne({ _id: targetUserId, isActive: true }).select("_id");
    if (!target) throw ApiError.notFound("Target user not found or inactive");
    convo = await upsertDirectConversation(req.user._id, target._id, req.user._id);
  } else if (type === "LEAD") {
    if (!leadId) throw ApiError.badRequest("leadId is required for lead discussion");
    const lead = await Lead.findOne(byIdOrCode(leadId));
    if (!lead) throw ApiError.notFound("Lead not found");
    if (req.user.role === "EMPLOYEE") {
      if (!employee) throw ApiError.forbidden("Employee profile required");
      const allowed =
        String(lead.assignedEmployeeId || "") === String(employee._id) ||
        String(lead.createdByEmployeeId || "") === String(employee._id);
      if (!allowed) throw ApiError.forbidden("You are not assigned to this lead");
    }
    convo = await upsertLeadConversation(lead, req.user._id);
  } else {
    if (!workId) throw ApiError.badRequest("workId is required for work order discussion");
    const work = await Work.findOne(byIdOrCode(workId, "code"));
    if (!work) throw ApiError.notFound("Work order not found");
    if (req.user.role === "EMPLOYEE") {
      if (!employee) throw ApiError.forbidden("Employee profile required");
      const allowed =
        String(work.employeeId || "") === String(employee._id) ||
        String(work.salesEmployeeId || "") === String(employee._id);
      if (!allowed) throw ApiError.forbidden("You are not assigned to this work order");
    }
    convo = await upsertWorkConversation(work, req.user._id);
  }

  return sendCreated(res, serializeConversation(convo, req.user._id));
});

/** GET /api/chat/conversations/:id/messages */
export const listChatMessages = asyncHandler(async (req, res) => {
  const convo = await ChatConversation.findById(req.params.id);
  if (!convo || !convo.isActive) throw ApiError.notFound("Conversation not found");
  const isParticipant = (convo.participantUserIds || []).some(
    (id) => String(id) === String(req.user._id)
  );
  if (!isParticipant) throw ApiError.forbidden("You do not have access to this conversation");

  const messages = await ChatMessage.find({ conversationId: convo._id })
    .sort({ createdAt: 1 })
    .limit(200)
    .lean();

  return sendSuccess(
    res,
    messages.map((m) => ({ ...m, id: String(m._id), _id: undefined }))
  );
});

/** POST /api/chat/conversations/:id/messages */
export const sendChatMessage = asyncHandler(async (req, res) => {
  const convo = await ChatConversation.findById(req.params.id);
  if (!convo || !convo.isActive) throw ApiError.notFound("Conversation not found");
  const isParticipant = (convo.participantUserIds || []).some(
    (id) => String(id) === String(req.user._id)
  );
  if (!isParticipant) throw ApiError.forbidden("You do not have access to this conversation");

  const { message } = await postChatMessage({
    conversation: convo,
    user: req.user,
    body: req.body.body,
    clientMessageId: req.body.clientMessageId || "",
  });

  return sendCreated(res, message.toJSON());
});

/** POST /api/chat/conversations/:id/read */
export const markChatConversationRead = asyncHandler(async (req, res) => {
  const convo = await ChatConversation.findById(req.params.id);
  if (!convo || !convo.isActive) throw ApiError.notFound("Conversation not found");
  const isParticipant = (convo.participantUserIds || []).some(
    (id) => String(id) === String(req.user._id)
  );
  if (!isParticipant) throw ApiError.forbidden("You do not have access to this conversation");

  await markConversationRead(convo, req.user._id);
  return sendSuccess(res, serializeConversation(convo, req.user._id));
});
