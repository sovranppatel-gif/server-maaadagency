import path from "node:path";
import mongoose from "mongoose";
import { Client } from "../models/Client.js";
import { Employee } from "../models/Employee.js";
import { Lead } from "../models/Lead.js";
import { Project } from "../models/Project.js";
import { Quotation } from "../models/Quotation.js";
import { Service } from "../models/Service.js";
import { Work } from "../models/Work.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { ApiError } from "../utils/ApiError.js";
import { sendCreated, sendSuccess } from "../utils/apiResponse.js";
import { buildMeta, escapeRegex, getPagination, isObjectId } from "../utils/query.js";
import { q } from "../middleware/validate.js";
import { loadGeneralSettings } from "../services/settings.service.js";
import { calculateQuotationTotals } from "../services/quotationMath.js";
import { generateQuotationPdf } from "../services/quotationPdf.js";
import { recalcClientStats, recalcEmployeeStats } from "../services/stats.service.js";
import { notifyEmployeeOnce, notifyOnce, notifyWork } from "../services/notification.service.js";
import { emitEvent } from "../config/socket.js";

const isAdmin = (user) => user?.role === "ADMIN" || user?.role === "MASTER_ADMIN";
const isMasterAdmin = (user) => user?.role === "MASTER_ADMIN";
const employeeIdOf = (user) => user?.employee?._id ?? user?.employee;
const quoteLookup = (id) => isObjectId(id)
  ? { _id: id }
  : { quotationNumber: String(id).trim().toUpperCase() };

function serializedQuote(quote, employeeView = false) {
  const data = quote.toJSON();
  delete data.creationIdempotencyKey;
  for (const entry of data.history ?? []) delete entry.idempotencyKey;
  if (employeeView) {
    delete data.internalNotes;
    for (const version of data.versions ?? []) delete version.internalNotes;
  }
  return data;
}

function requireIdempotencyKey(req) {
  const key = req.get("Idempotency-Key")?.trim();
  if (!key || !/^[A-Za-z0-9_-]{16,100}$/.test(key)) {
    throw ApiError.badRequest("A valid Idempotency-Key header is required");
  }
  return key;
}

async function findQuote(id) {
  const quote = await Quotation.findOne(quoteLookup(id));
  if (!quote) throw ApiError.notFound("Quotation not found");
  return quote;
}

async function requireSalesEmployee(req) {
  if (req.user?.role !== "EMPLOYEE") throw ApiError.forbidden();
  const employeeId = employeeIdOf(req.user);
  const employee = employeeId
    ? await Employee.findById(employeeId).select("name department isActive")
    : null;
  if (!employee?.isActive) {
    throw ApiError.forbidden("Quotation access is limited to active employees");
  }
  if (employee.department !== "Sales") {
    const hasAssignedLead = await Lead.exists({ assignedEmployeeId: employee._id });
    if (!hasAssignedLead) {
      throw ApiError.forbidden("Quotation access requires Sales department or an assigned lead");
    }
  }
  return employee;
}

async function assertQuoteAccess(req, quote) {
  if (isAdmin(req.user)) return null;
  const employee = await requireSalesEmployee(req);
  const employeeId = String(employee._id);
  if (String(quote.assignedSalesEmployeeId ?? "") !== employeeId) {
    throw ApiError.notFound("Quotation not found");
  }
  if (quote.leadId) {
    const lead = await Lead.findById(quote.leadId).select("assignedEmployeeId");
    if (!lead || String(lead.assignedEmployeeId ?? "") !== employeeId) {
      throw ApiError.notFound("Quotation not found");
    }
  }
  return employee;
}

async function assertCanEdit(req, quote) {
  const employee = await assertQuoteAccess(req, quote);
  if (!["DRAFT", "REVISION_REQUESTED"].includes(quote.status)) {
    throw ApiError.conflict("Only editable quotation drafts can be changed");
  }
  if (!employee) return;
  if (String(quote.createdByEmployeeId ?? "") !== String(employee._id)) {
    throw ApiError.notFound("Quotation not found");
  }
}

async function resolveLineItems(items) {
  const resolved = await Promise.all(items.map(async (item) => {
    if (!item.serviceId) return { ...item, serviceId: undefined };
    const service = await Service.findById(item.serviceId).select("name");
    if (!service) throw ApiError.badRequest("A selected service no longer exists");
    return { ...item, serviceId: service._id, serviceName: service.name };
  }));
  return calculateQuotationTotals(resolved);
}

function userHistory(req, action, version, values = {}) {
  return {
    action,
    version,
    actorId: req.user._id,
    actorName: req.user.name ?? "User",
    at: new Date(),
    ...values,
  };
}

function currentVersionSnapshot(quote) {
  return {
    version: quote.version,
    status: quote.status,
    approvalStatus: quote.approvalStatus,
    lineItems: quote.lineItems.map((item) => item.toObject()),
    totals: quote.totals.toObject(),
    clientDetails: quote.clientDetails.toObject(),
    leadCode: quote.leadCode,
    validFrom: quote.validFrom,
    validUntil: quote.validUntil,
    currency: quote.currency,
    paymentTerms: quote.paymentTerms,
    termsAndConditions: quote.termsAndConditions,
    internalNotes: quote.internalNotes,
    approvedAt: quote.approvedAt,
    approvedBy: quote.approvedBy,
    approvedByName: quote.approvedByName,
    sentAt: quote.sentAt,
    sentBy: quote.sentBy,
    sentByName: quote.sentByName,
    sentMethod: quote.sentMethod,
    rejectionType: quote.rejectionType,
    rejectionReason: quote.rejectionReason,
    revisionReason: quote.revisionReason,
    revisionRequestedAt: quote.revisionRequestedAt,
    revisionRequestedBy: quote.revisionRequestedBy,
    customerDecisionStatus: quote.customerDecisionStatus ?? "NOT_SENT",
    customerDecision: quote.customerDecision?.toObject(),
    convertedWorkId: quote.convertedWorkId,
    convertedWorkCode: quote.convertedWorkCode,
    convertedAt: quote.convertedAt,
    capturedAt: new Date(),
  };
}

async function applyTransition(quote, req, {
  action,
  targetStatus,
  allowedStatuses,
  set = {},
  unset = {},
  note,
}) {
  const idempotencyKey = requireIdempotencyKey(req);
  if (quote.history.some((entry) => entry.idempotencyKey === idempotencyKey)) {
    return { quote, changed: false };
  }
  if (quote.status === targetStatus) return { quote, changed: false };
  if (!allowedStatuses.includes(quote.status)) {
    throw ApiError.conflict(`Cannot ${action.replaceAll("_", " ")} a quotation in ${quote.status}`);
  }

  const fromStatus = quote.status;
  const update = {
    $push: {
      history: userHistory(req, action, quote.version, {
        fromStatus,
        toStatus: targetStatus,
        note,
        idempotencyKey,
      }),
    },
  };
  if (Object.keys(set).length) update.$set = set;
  if (Object.keys(unset).length) update.$unset = unset;
  const updated = await Quotation.findOneAndUpdate(
    { _id: quote._id, version: quote.version, status: fromStatus },
    update,
    { new: true, runValidators: true }
  );
  if (updated) return { quote: updated, changed: true };

  const latest = await Quotation.findById(quote._id);
  if (latest?.history.some((entry) => entry.idempotencyKey === idempotencyKey)) {
    return { quote: latest, changed: false };
  }
  if (latest?.status === targetStatus) return { quote: latest, changed: false };
  throw ApiError.conflict("Quotation changed while this action was being processed; reload and retry");
}

function employeeNotificationId(quote) {
  return quote.assignedSalesEmployeeId ?? quote.createdByEmployeeId;
}

/** GET /api/quotations/catalog — only the active Sales catalog needed by quote editors. */
export const quotationCatalog = asyncHandler(async (req, res) => {
  if (req.user.role === "EMPLOYEE") await requireSalesEmployee(req);
  const services = await Service.find({ status: "Active" }).select("name").sort({ name: 1 }).lean();
  return sendSuccess(res, services.map((service) => ({ id: String(service._id), name: service.name })));
});

/** GET /api/quotations — employee results are limited to currently assigned Sales leads. */
export const listQuotations = asyncHandler(async (req, res) => {
  const query = q(req);
  const { page, limit, skip } = getPagination(query, { defaultLimit: 20, maxLimit: 100 });
  const filter = {};

  if (req.user.role === "EMPLOYEE") {
    const employee = await requireSalesEmployee(req);
    const leadIds = await Lead.distinct("_id", { assignedEmployeeId: employee._id });
    filter.assignedSalesEmployeeId = employee._id;
    filter.$and = [{
      $or: [
        { leadId: { $in: leadIds } },
        { leadId: { $exists: false } },
        { leadId: null },
      ],
    }];
  }
  if (query.status && query.status !== "All") filter.status = query.status;
  if (query.leadId) {
    if (!isObjectId(query.leadId)) throw ApiError.badRequest("Invalid lead ID");
    filter.leadId = query.leadId;
  }
  if (query.expiringOnly === "true") {
    filter.status = "SENT";
    filter.validUntil = { $gte: new Date(), $lte: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) };
  }
  if (query.search) {
    const pattern = new RegExp(escapeRegex(query.search), "i");
    const searchFilter = { $or: [
      { quotationNumber: pattern },
      { leadCode: pattern },
      { "clientDetails.name": pattern },
      { "clientDetails.company": pattern },
    ] };
    if (filter.$and) filter.$and.push(searchFilter);
    else filter.$or = searchFilter.$or;
  }

  const [quotes, total] = await Promise.all([
    Quotation.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit),
    Quotation.countDocuments(filter),
  ]);
  return sendSuccess(res, quotes.map((quote) => serializedQuote(quote, req.user.role === "EMPLOYEE")), {
    meta: buildMeta({ page, limit, total }),
  });
});

/** GET /api/quotations/summary — expiry reminders are derived from validUntil, not a scheduler. */
export const quotationSummary = asyncHandler(async (req, res) => {
  const filter = { status: "SENT" };
  if (req.user.role === "EMPLOYEE") {
    const employee = await requireSalesEmployee(req);
    const leadIds = await Lead.distinct("_id", { assignedEmployeeId: employee._id });
    filter.assignedSalesEmployeeId = employee._id;
    filter.$or = [
      { leadId: { $in: leadIds } },
      { leadId: { $exists: false } },
      { leadId: null },
    ];
  }
  const now = new Date();
  const sevenDays = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  const [expiringSoon, expired] = await Promise.all([
    Quotation.countDocuments({ ...filter, validUntil: { $gte: now, $lte: sevenDays } }),
    Quotation.countDocuments({ ...filter, validUntil: { $lt: now } }),
  ]);
  return sendSuccess(res, { expiringSoon, expired });
});

/** POST /api/quotations — creates an idempotent draft from a lead or client. */
export const createQuotation = asyncHandler(async (req, res) => {
  const idempotencyKey = requireIdempotencyKey(req);
  const employee = req.user.role === "EMPLOYEE" ? await requireSalesEmployee(req) : null;
  const prior = await Quotation.findOne({
    createdBy: req.user._id,
    creationIdempotencyKey: idempotencyKey,
  }).select("+creationIdempotencyKey");
  if (prior) return sendSuccess(res, serializedQuote(prior, Boolean(employee)));

  const lead = req.body.leadId ? await Lead.findById(req.body.leadId) : null;
  if (req.body.leadId && !lead) throw ApiError.notFound("Lead not found");
  if (employee && (!lead || String(lead.assignedEmployeeId ?? "") !== String(employee._id))) {
    throw ApiError.notFound("Lead not found");
  }
  if (lead && req.body.clientId && String(lead.clientId) !== String(req.body.clientId)) {
    throw ApiError.badRequest("The selected lead does not belong to the selected client");
  }

  const clientId = lead?.clientId ?? req.body.clientId;
  const client = clientId ? await Client.findById(clientId) : null;
  if (!client) throw ApiError.badRequest("A valid client is required");

  let assignedSalesEmployeeId = employee?._id ?? req.body.assignedSalesEmployeeId;
  if (!employee && !assignedSalesEmployeeId && lead?.assignedEmployeeId) {
    const currentLeadOwner = await Employee.findById(lead.assignedEmployeeId).select("department isActive");
    if (currentLeadOwner?.isActive) {
      assignedSalesEmployeeId = currentLeadOwner._id;
    }
  }
  if (!employee && assignedSalesEmployeeId) {
    const salesEmployee = await Employee.findById(assignedSalesEmployeeId).select("department isActive");
    if (!salesEmployee?.isActive) {
      throw ApiError.badRequest("Assigned quotation owner must be an active employee");
    }
    if (lead && String(lead.assignedEmployeeId ?? "") !== String(salesEmployee._id)) {
      throw ApiError.badRequest("The quotation owner must currently be assigned to this lead");
    }
    assignedSalesEmployeeId = salesEmployee._id;
  }

  const { lineItems, totals } = await resolveLineItems(req.body.lineItems);
  const quote = new Quotation({
    leadId: lead?._id,
    leadCode: lead?.code,
    clientId: client._id,
    clientDetails: {
      name: client.name,
      company: client.company,
      phone: client.phone,
      email: client.email,
    },
    createdBy: req.user._id,
    createdByEmployeeId: employee?._id,
    assignedSalesEmployeeId,
    creationIdempotencyKey: idempotencyKey,
    status: "DRAFT",
    approvalStatus: "NOT_SUBMITTED",
    lineItems,
    totals,
    validFrom: new Date(req.body.validFrom),
    validUntil: new Date(req.body.validUntil),
    currency: "INR",
    paymentTerms: req.body.paymentTerms,
    termsAndConditions: req.body.termsAndConditions,
    internalNotes: employee ? "" : req.body.internalNotes,
    history: [userHistory(req, "draft_created", 1, { toStatus: "DRAFT", idempotencyKey })],
  });

  try {
    await quote.save();
  } catch (error) {
    if (error?.code === 11000) {
      const duplicate = await Quotation.findOne({
        createdBy: req.user._id,
        creationIdempotencyKey: idempotencyKey,
      }).select("+creationIdempotencyKey");
      if (duplicate) return sendSuccess(res, serializedQuote(duplicate, Boolean(employee)));
    }
    throw error;
  }
  return sendCreated(res, serializedQuote(quote, Boolean(employee)));
});

/** GET /api/quotations/:id */
export const getQuotation = asyncHandler(async (req, res) => {
  const quote = await findQuote(req.params.id);
  const employee = await assertQuoteAccess(req, quote);
  return sendSuccess(res, serializedQuote(quote, Boolean(employee)));
});

/** PATCH /api/quotations/:id — draft content only; totals are recalculated. */
export const updateQuotationDraft = asyncHandler(async (req, res) => {
  const quote = await findQuote(req.params.id);
  const employee = await assertCanEdit(req, quote);
  const { lineItems, totals } = await resolveLineItems(req.body.lineItems);

  const updated = await Quotation.findOneAndUpdate(
    { _id: quote._id, version: quote.version, status: quote.status },
    {
      $set: {
        lineItems,
        totals,
        validFrom: new Date(req.body.validFrom),
        validUntil: new Date(req.body.validUntil),
        currency: "INR",
        paymentTerms: req.body.paymentTerms,
        termsAndConditions: req.body.termsAndConditions,
        ...(employee ? {} : { internalNotes: req.body.internalNotes }),
      },
      $push: {
        history: userHistory(req, "draft_updated", quote.version, {
          fromStatus: quote.status,
          toStatus: quote.status,
        }),
      },
    },
    { new: true, runValidators: true }
  );
  if (!updated) throw ApiError.conflict("Quotation changed while it was being edited; reload and retry");
  return sendSuccess(res, serializedQuote(updated, Boolean(employee)));
});

/** POST /api/quotations/:id/submit */
export const submitQuotation = asyncHandler(async (req, res) => {
  const quote = await findQuote(req.params.id);
  const employee = await assertQuoteAccess(req, quote);
  const result = await applyTransition(quote, req, {
    action: "submitted_for_approval",
    targetStatus: "PENDING_APPROVAL",
    allowedStatuses: ["DRAFT", "REVISION_REQUESTED"],
    set: {
      status: "PENDING_APPROVAL",
      approvalStatus: "PENDING",
    },
    unset: {
      revisionReason: 1,
      revisionRequestedAt: 1,
      revisionRequestedBy: 1,
    },
  });
  if (result.changed) {
    await notifyOnce(`quotation:${quote._id}:v${quote.version}:submitted`, {
      title: "Quotation submitted for approval",
      description: `${quote.quotationNumber} for ${quote.clientDetails.company || quote.clientDetails.name} is awaiting review.`,
      category: "Work",
      href: `/master-admin/quotations/${quote._id}`,
    });
  }
  return sendSuccess(res, serializedQuote(result.quote, Boolean(employee)));
});

/** POST /api/quotations/:id/approve — only MASTER_ADMIN can approve. */
export const approveQuotation = asyncHandler(async (req, res) => {
  if (!isMasterAdmin(req.user)) throw ApiError.forbidden("Only Master Admin can approve quotations");
  const quote = await findQuote(req.params.id);
  const now = new Date();
  const result = await applyTransition(quote, req, {
    action: "approved",
    targetStatus: "APPROVED",
    allowedStatuses: ["PENDING_APPROVAL"],
    set: {
      status: "APPROVED",
      approvalStatus: "APPROVED",
      approvedAt: now,
      approvedBy: req.user._id,
      approvedByName: req.user.name,
      rejectionType: undefined,
      rejectionReason: undefined,
    },
  });
  if (result.changed) {
    const employeeId = employeeNotificationId(quote);
    if (employeeId) {
      await notifyEmployeeOnce(employeeId, `quotation:${quote._id}:v${quote.version}:approved`, {
        title: "Quotation approved",
        description: `${quote.quotationNumber} has been approved.`,
        href: `/employee/quotations/${quote._id}`,
      });
    }
  }
  return sendSuccess(res, serializedQuote(result.quote));
});

/** POST /api/quotations/:id/reject — internal approval rejection. */
export const rejectQuotation = asyncHandler(async (req, res) => {
  if (!isMasterAdmin(req.user)) throw ApiError.forbidden("Only Master Admin can reject quotations");
  const quote = await findQuote(req.params.id);
  const result = await applyTransition(quote, req, {
    action: "approval_rejected",
    targetStatus: "REJECTED",
    allowedStatuses: ["PENDING_APPROVAL"],
    set: {
      status: "REJECTED",
      approvalStatus: "REJECTED",
      rejectionType: "APPROVAL",
      rejectionReason: req.body.reason,
    },
    note: req.body.reason,
  });
  if (result.changed) {
    const employeeId = employeeNotificationId(quote);
    if (employeeId) {
      await notifyEmployeeOnce(employeeId, `quotation:${quote._id}:v${quote.version}:approval-rejected`, {
        title: "Quotation rejected",
        description: `${quote.quotationNumber}: ${req.body.reason}`,
        href: `/employee/quotations/${quote._id}`,
      });
    }
  }
  return sendSuccess(res, serializedQuote(result.quote));
});

/** POST /api/quotations/:id/request-revision */
export const requestQuotationRevision = asyncHandler(async (req, res) => {
  if (!isMasterAdmin(req.user)) throw ApiError.forbidden("Only Master Admin can request quotation revisions");
  const quote = await findQuote(req.params.id);
  const result = await applyTransition(quote, req, {
    action: "revision_requested",
    targetStatus: "REVISION_REQUESTED",
    allowedStatuses: ["PENDING_APPROVAL"],
    set: {
      status: "REVISION_REQUESTED",
      approvalStatus: "REVISION_REQUESTED",
      revisionReason: req.body.reason,
      revisionRequestedAt: new Date(),
      revisionRequestedBy: req.user._id,
    },
    note: req.body.reason,
  });
  if (result.changed) {
    const employeeId = employeeNotificationId(quote);
    if (employeeId) {
      await notifyEmployeeOnce(employeeId, `quotation:${quote._id}:v${quote.version}:revision-requested`, {
        title: "Quotation revision requested",
        description: `${quote.quotationNumber}: ${req.body.reason}`,
        href: `/employee/quotations/${quote._id}`,
      });
    }
  }
  return sendSuccess(res, serializedQuote(result.quote));
});

/** POST /api/quotations/:id/sent — records the real sending action; does not send email/WhatsApp. */
export const recordQuotationSent = asyncHandler(async (req, res) => {
  if (!isMasterAdmin(req.user)) throw ApiError.forbidden("Only Master Admin can record a sent quotation");
  const quote = await findQuote(req.params.id);
  if (quote.validUntil < new Date()) throw ApiError.conflict("An expired quotation cannot be sent");
  const now = new Date();
  const result = await applyTransition(quote, req, {
    action: "sent_to_customer",
    targetStatus: "SENT",
    allowedStatuses: ["APPROVED"],
    set: {
      status: "SENT",
      customerDecisionStatus: "SENT",
      sentAt: now,
      sentBy: req.user._id,
      sentByName: req.user.name,
      sentMethod: req.body.sentMethod,
    },
  });
  return sendSuccess(res, serializedQuote(result.quote));
});

/** POST /api/quotations/:id/customer-decision — Admin-recorded customer outcome, separate from internal approval. */
export const recordCustomerDecision = asyncHandler(async (req, res) => {
  if (!isAdmin(req.user)) throw ApiError.forbidden("Only Admin or Master Admin can record customer acceptance decisions");
  const quote = await findQuote(req.params.id);
  const decision = req.body.decision;
  const idempotencyKey = requireIdempotencyKey(req);

  if (quote.history.some((entry) => entry.idempotencyKey === idempotencyKey)) {
    return sendSuccess(res, serializedQuote(quote));
  }
  if (quote.approvalStatus !== "APPROVED") {
    throw ApiError.conflict("Quotation must be internally approved before recording a customer decision");
  }
  if (["ACCEPTED", "REJECTED"].includes(quote.status)) {
    if (quote.customerDecisionStatus === decision) return sendSuccess(res, serializedQuote(quote));
    throw ApiError.conflict(`Customer decision is already finalized as ${quote.customerDecisionStatus}; start a new revision to change it`);
  }
  if (quote.status !== "SENT") {
    throw ApiError.conflict(`Cannot record customer decision while quotation is in ${quote.status}; mark it sent first`);
  }

  const now = new Date();
  const evidenceType = req.body.evidenceType || "OTHER";
  const evidenceReference = req.body.evidenceReference?.trim() || "";
  const note = req.body.note?.trim() || "";
  const decisionRecord = {
    outcome: decision,
    evidenceType,
    evidenceReference,
    note,
    decidedAt: now,
    recordedBy: req.user._id,
    recordedByName: req.user.name ?? "Admin",
    quotationVersion: quote.version,
  };

  const targetStatus =
    decision === "ACCEPTED"
      ? "ACCEPTED"
      : decision === "REJECTED"
        ? "REJECTED"
        : "REVISION_REQUESTED";

  const updated = await Quotation.findOneAndUpdate(
    { _id: quote._id, version: quote.version, status: "SENT" },
    {
      $set: {
        status: targetStatus,
        customerDecisionStatus: decision,
        customerDecision: decisionRecord,
        ...(decision === "REJECTED" ? { rejectionType: "CUSTOMER", rejectionReason: note } : {}),
        ...(decision === "CHANGES_REQUESTED" ? {
          revisionReason: note || "Customer requested changes",
          revisionRequestedAt: now,
          revisionRequestedBy: req.user._id,
        } : {}),
      },
      ...(decision === "ACCEPTED" ? { $unset: { rejectionType: 1, rejectionReason: 1 } } : {}),
      $push: {
        customerDecisionHistory: decisionRecord,
        history: userHistory(req, `customer_${decision.toLowerCase()}`, quote.version, {
          fromStatus: "SENT",
          toStatus: targetStatus,
          note: [evidenceType, evidenceReference, note].filter(Boolean).join(" · "),
          idempotencyKey,
        }),
      },
    },
    { new: true, runValidators: true }
  );

  if (!updated) {
    const latest = await Quotation.findById(quote._id);
    if (latest?.history.some((entry) => entry.idempotencyKey === idempotencyKey)) {
      return sendSuccess(res, serializedQuote(latest));
    }
    throw ApiError.conflict("Quotation changed while recording customer decision; reload and retry");
  }

  const employeeId = employeeNotificationId(updated);
  if (employeeId) {
    await notifyEmployeeOnce(employeeId, `quotation:${updated._id}:v${updated.version}:customer-${decision}`, {
      title: `Customer ${decision === "ACCEPTED" ? "accepted" : decision === "REJECTED" ? "rejected" : "requested changes on"} quotation`,
      description: `${updated.quotationNumber} v${updated.version}${note ? `: ${note.slice(0, 120)}` : ""}`,
      href: `/employee/quotations/${updated._id}`,
    });
  }

  return sendSuccess(res, serializedQuote(updated));
});

/** POST /api/quotations/:id/convert-to-work — converts an internally approved & customer-accepted quote to a Work Order. */
export const convertQuotationToWork = asyncHandler(async (req, res) => {
  if (!isAdmin(req.user)) throw ApiError.forbidden("Only Admin or Master Admin can convert quotations to Work Orders");
  const idempotencyKey = requireIdempotencyKey(req);
  const quote = await findQuote(req.params.id);

  const existingConversion = quote.history.some(
    (entry) =>
      entry.action === "converted_to_work" &&
      entry.version === quote.version &&
      entry.idempotencyKey === idempotencyKey
  );
  if (quote.convertedWorkId) {
    if (existingConversion) {
      const existingWork = await Work.findById(quote.convertedWorkId);
      return sendSuccess(res, {
        work: existingWork ? existingWork.toJSON() : { id: String(quote.convertedWorkId), code: quote.convertedWorkCode },
        quotation: serializedQuote(quote),
        workRoute: `/master-admin/work/${quote.convertedWorkId}`,
      });
    }
    throw ApiError.conflict(
      `Quotation ${quote.quotationNumber} v${quote.version} has already been converted to Work Order ${quote.convertedWorkCode || quote.convertedWorkId}`
    );
  }

  if (quote.approvalStatus !== "APPROVED") {
    throw ApiError.conflict("Quotation must be internally approved before converting to a Work Order");
  }
  if (
    quote.status !== "ACCEPTED" ||
    quote.customerDecisionStatus !== "ACCEPTED" ||
    quote.customerDecision?.outcome !== "ACCEPTED"
  ) {
    throw ApiError.conflict("Customer acceptance must be recorded before converting a quotation to a Work Order");
  }
  if (!Array.isArray(quote.lineItems) || quote.lineItems.length === 0) {
    throw ApiError.unprocessable("Quotation must have at least one service line item to convert to Work Order");
  }

  const client = quote.clientId ? await Client.findById(quote.clientId) : null;
  if (!client || !client.name?.trim() || !client.phone?.trim()) {
    throw ApiError.unprocessable("Complete client details (name and phone) are required before converting to Work Order");
  }

  const execEmployee = req.body.employeeId ? await Employee.findById(req.body.employeeId) : null;
  if (req.body.employeeId && (!execEmployee || !execEmployee.isActive)) {
    throw ApiError.badRequest("Selected execution employee was not found or is deactivated");
  }

  const project = req.body.projectId ? await Project.findById(req.body.projectId) : null;
  if (req.body.projectId && (!project || String(project.clientId) !== String(client._id))) {
    throw ApiError.badRequest("Selected project does not belong to this client");
  }

  const lead = quote.leadId ? await Lead.findById(quote.leadId) : null;
  const salesEmployeeId = lead?.assignedEmployeeId ?? quote.assignedSalesEmployeeId ?? undefined;
  const actor = req.user?.name ?? "Admin";
  const now = new Date();

  const defaultScope = quote.lineItems
    .map((item) => `${item.serviceName}${item.description ? `: ${item.description}` : ""}`)
    .join("\n")
    .slice(0, 5000);
  const serviceSummary = req.body.service?.trim()
    || quote.lineItems.map((item) => item.serviceName).filter(Boolean).join(", ").slice(0, 150)
    || lead?.service
    || "Agency Service";

  const workPayload = {
    leadId: lead?._id ?? quote.leadId ?? undefined,
    quotationId: quote._id,
    quotationNumber: quote.quotationNumber,
    quotationVersion: quote.version,
    acceptedAmountPaise: quote.totals.grandTotalPaise,
    salesEmployeeId,
    clientId: client._id,
    clientName: client.company || client.name,
    employeeId: execEmployee?._id,
    projectId: project?._id,
    teamDepartment: req.body.teamDepartment?.trim() || execEmployee?.department || "",
    title: req.body.title,
    description: req.body.description?.trim() || req.body.notes?.trim() || defaultScope,
    scope: req.body.scope?.trim() || defaultScope,
    deliverables: req.body.deliverables?.trim() || "",
    service: serviceSummary,
    priority: req.body.priority ?? lead?.priority ?? "MEDIUM",
    startDate: req.body.startDate ? new Date(req.body.startDate) : now,
    deadline: new Date(req.body.deadline),
    status: execEmployee ? "ASSIGNED" : "UNASSIGNED",
  };

  let createdWork = null;
  let claimedQuote = null;

  async function runConversion(session = null) {
    const workDoc = new Work(workPayload);
    workDoc.log("Work Order Created from Quotation", actor, `Converted from ${quote.quotationNumber} v${quote.version}`);
    if (execEmployee) workDoc.log(`Execution assigned to ${execEmployee.name}`, actor);
    await workDoc.save(session ? { session } : undefined);
    createdWork = workDoc;

    const quoteUpdateOpts = { new: true, runValidators: true, ...(session ? { session } : {}) };
    claimedQuote = await Quotation.findOneAndUpdate(
      {
        _id: quote._id,
        version: quote.version,
        status: "ACCEPTED",
        $or: [{ convertedWorkId: { $exists: false } }, { convertedWorkId: null }],
      },
      {
        $set: {
          convertedWorkId: workDoc._id,
          convertedWorkCode: workDoc.code,
          convertedAt: now,
          convertedBy: req.user._id,
          convertedByName: actor,
        },
        $push: {
          history: userHistory(req, "converted_to_work", quote.version, {
            fromStatus: "ACCEPTED",
            toStatus: "ACCEPTED",
            note: `Converted to Work Order ${workDoc.code}`,
            idempotencyKey,
          }),
        },
      },
      quoteUpdateOpts
    );

    if (!claimedQuote) {
      throw ApiError.conflict("Quotation was already converted concurrently");
    }

    if (lead) {
      // Explicitly preserve Sales Owner (lead.assignedEmployeeId) untouched!
      lead.log(
        `Converted ${quote.quotationNumber} to Work Order ${workDoc.code}`,
        actor,
        execEmployee ? `Execution assigned to ${execEmployee.name}` : undefined
      );
      await lead.save(session ? { session } : undefined);
    }
  }

  // Prefer MongoDB transaction when replica set is active; safely fall back on standalone Mongo with compensating rollback.
  let session = null;
  try {
    session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        await runConversion(session);
      });
    } catch (txErr) {
      const msg = txErr?.message || "";
      const unsupportedTx =
        txErr?.code === 20 ||
        /Transaction numbers are only allowed on a replica set/i.test(msg) ||
        /does not support transactions/i.test(msg);
      if (!unsupportedTx) throw txErr;
      createdWork = null;
      claimedQuote = null;
      await runConversion(null);
    }
  } catch (err) {
    if (createdWork?._id && !claimedQuote) {
      await Work.deleteOne({ _id: createdWork._id }).catch(() => null);
    }
    if (err?.code === 11000) {
      const latestQuote = await Quotation.findById(quote._id);
      const replay = latestQuote?.history.some(
        (e) => e.action === "converted_to_work" && e.version === quote.version && e.idempotencyKey === idempotencyKey
      );
      if (replay && latestQuote?.convertedWorkId) {
        const replayWork = await Work.findById(latestQuote.convertedWorkId);
        return sendSuccess(res, {
          work: replayWork ? replayWork.toJSON() : { id: String(latestQuote.convertedWorkId), code: latestQuote.convertedWorkCode },
          quotation: serializedQuote(latestQuote),
          workRoute: `/master-admin/work/${latestQuote.convertedWorkId}`,
        });
      }
      throw ApiError.conflict("This quotation version has already been converted to a Work Order");
    }
    throw err;
  } finally {
    if (session) await session.endSession().catch(() => null);
  }

  await Promise.all([
    execEmployee ? recalcEmployeeStats(execEmployee._id) : null,
    recalcClientStats(client._id),
  ]);

  await Promise.all([
    notifyOnce(`work:${createdWork._id}:converted`, {
      title: "Quotation converted to Work Order",
      description: `${quote.quotationNumber} v${quote.version} → ${createdWork.code}`,
      category: "Work",
      href: `/master-admin/work/${createdWork.code}`,
    }),
    execEmployee
      ? notifyEmployeeOnce(execEmployee._id, `work:${createdWork._id}:assigned`, {
          title: "New Work Order assigned to you",
          description: `${createdWork.code}: ${createdWork.title}`,
          href: `/employee/tasks/${createdWork.code}`,
        })
      : null,
  ]);
  emitEvent("work:new", createdWork.toJSON());

  return sendCreated(res, {
    work: createdWork.toJSON(),
    quotation: serializedQuote(claimedQuote),
    workRoute: `/master-admin/work/${createdWork.id}`,
  });
});

/** POST /api/quotations/:id/expire — explicit Admin action after the validity date. */
export const expireQuotation = asyncHandler(async (req, res) => {
  if (!isMasterAdmin(req.user)) throw ApiError.forbidden("Only Master Admin can mark quotations expired");
  const quote = await findQuote(req.params.id);
  if (quote.validUntil >= new Date()) throw ApiError.conflict("The quotation has not reached its expiry date");
  const result = await applyTransition(quote, req, {
    action: "marked_expired",
    targetStatus: "EXPIRED",
    allowedStatuses: ["SENT"],
    set: { status: "EXPIRED" },
  });
  return sendSuccess(res, serializedQuote(result.quote));
});

/** POST /api/quotations/:id/revise — preserves the prior version before opening a new draft. */
export const startQuotationRevision = asyncHandler(async (req, res) => {
  const quote = await findQuote(req.params.id);
  const employee = await assertQuoteAccess(req, quote);
  if (
    !["APPROVED", "SENT", "ACCEPTED", "REJECTED", "EXPIRED"].includes(quote.status) &&
    !(quote.status === "REVISION_REQUESTED" && quote.customerDecisionStatus === "CHANGES_REQUESTED")
  ) {
    throw ApiError.conflict("A new version can only start from an approved or customer-facing quotation");
  }
  const idempotencyKey = requireIdempotencyKey(req);
  if (quote.history.some((entry) => entry.idempotencyKey === idempotencyKey)) {
    return sendSuccess(res, serializedQuote(quote, Boolean(employee)));
  }
  const nextVersion = quote.version + 1;
  const previousStatus = quote.status;
  const updated = await Quotation.findOneAndUpdate(
    { _id: quote._id, version: quote.version, status: previousStatus },
    {
      $set: {
        version: nextVersion,
        status: "DRAFT",
        approvalStatus: "NOT_SUBMITTED",
        customerDecisionStatus: "NOT_SENT",
      },
      $unset: {
        approvedAt: 1,
        approvedBy: 1,
        approvedByName: 1,
        sentAt: 1,
        sentBy: 1,
        sentByName: 1,
        sentMethod: 1,
        rejectionType: 1,
        rejectionReason: 1,
        revisionReason: 1,
        revisionRequestedAt: 1,
        revisionRequestedBy: 1,
        customerDecision: 1,
        convertedWorkId: 1,
        convertedWorkCode: 1,
        convertedAt: 1,
        convertedBy: 1,
        convertedByName: 1,
      },
      $push: {
        versions: currentVersionSnapshot(quote),
        history: userHistory(req, "revision_created", nextVersion, {
          fromStatus: previousStatus,
          toStatus: "DRAFT",
          idempotencyKey,
        }),
      },
    },
    { new: true, runValidators: true }
  );
  if (updated) return sendSuccess(res, serializedQuote(updated, Boolean(employee)));

  const latest = await Quotation.findById(quote._id);
  if (latest?.history.some((entry) => entry.idempotencyKey === idempotencyKey)) {
    return sendSuccess(res, serializedQuote(latest, Boolean(employee)));
  }
  throw ApiError.conflict("Quotation changed while its revision was being started");
});

/** GET /api/quotations/:id/pdf — authorized on-demand PDF; no temp/public file is created. */
export const getQuotationPdf = asyncHandler(async (req, res) => {
  const quote = await findQuote(req.params.id);
  await assertQuoteAccess(req, quote);
  const requestedVersion = q(req).version;
  const snapshot = requestedVersion && requestedVersion !== quote.version
    ? quote.versions.find((item) => item.version === requestedVersion)
    : currentVersionSnapshot(quote);
  if (!snapshot) throw ApiError.notFound("Quotation version not found");
  if (
    snapshot.approvalStatus !== "APPROVED" ||
    !["APPROVED", "SENT", "ACCEPTED", "REJECTED", "EXPIRED"].includes(snapshot.status)
  ) {
    throw ApiError.conflict("A quotation PDF is available only for an approved version");
  }

  const general = await loadGeneralSettings();
  const logoPath = path.resolve(process.cwd(), "..", "frontend", "public", "images", "logo.png");
  const output = await generateQuotationPdf({ quote, snapshot, general, logoPath });
  const safeNumber = quote.quotationNumber.replace(/[^A-Z0-9-]/gi, "");
  res.set({
    "Content-Type": "application/pdf",
    "Content-Disposition": `inline; filename="${safeNumber}-v${snapshot.version}.pdf"`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  return res.status(200).send(output);
});
