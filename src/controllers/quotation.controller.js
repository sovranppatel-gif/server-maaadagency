import path from "node:path";
import mongoose from "mongoose";
import { Client } from "../models/Client.js";
import { Employee } from "../models/Employee.js";
import { Lead } from "../models/Lead.js";
import { LeadFollowUp } from "../models/LeadFollowUp.js";
import { Project } from "../models/Project.js";
import { Quotation } from "../models/Quotation.js";
import { Service } from "../models/Service.js";
import { Work } from "../models/Work.js";
import { PaymentRecord } from "../models/PaymentRecord.js";
import { quoteMilestoneFilter, reserveWorkScheduleDelta } from "../services/paymentSchedule.service.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { ApiError } from "../utils/ApiError.js";
import { sendCreated, sendSuccess } from "../utils/apiResponse.js";
import { buildMeta, escapeRegex, getPagination, isObjectId } from "../utils/query.js";
import { q } from "../middleware/validate.js";
import { loadGeneralSettings } from "../services/settings.service.js";
import { calculateQuotationTotals } from "../services/quotationMath.js";
import { calculateQuotationAdvancePaise } from "../services/financialCalculation.service.js";
import { generateQuotationPdf } from "../services/quotationPdf.js";
import { recalcClientStats, recalcEmployeeStats } from "../services/stats.service.js";
import { notifyEmployeeOnce, notifyOnce, notifyWork } from "../services/notification.service.js";
import { emitEvent } from "../config/socket.js";
import { upsertWorkConversation } from "../services/firebaseChat.service.js";
import { recordFollowUpAttempt, serializeFollowUp } from "./followUp.controller.js";

const isAdmin = (user) => user?.role === "ADMIN" || user?.role === "MASTER_ADMIN";
const isMasterAdmin = (user) => user?.role === "MASTER_ADMIN";
const employeeIdOf = (user) => user?.employee?._id ?? user?.employee;
const quoteLookup = (id) => isObjectId(id)
  ? { _id: id }
  : { quotationNumber: String(id).trim().toUpperCase() };

function serializedQuote(quote, employeeView = false) {
  const data = quote.toJSON();
  delete data.creationIdempotencyKey;
  const submittedEntries = (data.history ?? []).filter((entry) => entry.action === "submitted_for_approval");
  if (submittedEntries.length > 0 && !data.submittedAt) {
    data.submittedAt = submittedEntries[submittedEntries.length - 1].at;
  }
  for (const entry of data.history ?? []) delete entry.idempotencyKey;
  if (employeeView) {
    delete data.internalNotes;
    for (const version of data.versions ?? []) delete version.internalNotes;
  }
  return data;
}

function formatConvertedWorkSummary(work, assignee, employee) {
  const isAssignedExecutor = Boolean(
    employee && work.employeeId && String(work.employeeId) === String(employee._id)
  );
  return {
    id: String(work._id),
    code: work.code || "",
    title: work.title,
    service: work.service,
    status: work.status,
    deadline: work.deadline,
    progress: work.progress ?? 0,
    ...(employee
      ? {
          canEmployeeOpen: isAssignedExecutor,
          assignedEmployeeName: isAssignedExecutor
            ? assignee?.name || "You"
            : work.teamDepartment
              ? `${work.teamDepartment} Team`
              : "Execution Team Assigned",
        }
      : {
          employeeId: work.employeeId ? String(work.employeeId) : undefined,
          assignedEmployeeName: assignee?.name || "Unassigned",
          assignedEmployeeRole: assignee?.role || "",
          teamDepartment: work.teamDepartment || assignee?.department || "",
          canEmployeeOpen: true,
        }),
  };
}

async function attachConvertedWorkSummary(quoteJson, { employee = null } = {}) {
  if (!quoteJson) return quoteJson;
  const versionIds = (quoteJson.versions ?? []).map((version) => version.convertedWorkId).filter(Boolean);
  const workIds = [...new Set([quoteJson.convertedWorkId, ...versionIds].filter(Boolean).map(String))];
  if (workIds.length === 0) return quoteJson;
  const works = await Work.find({ _id: { $in: workIds } })
    .select("code title service status deadline progress employeeId teamDepartment")
    .lean();
  const empIds = [...new Set(works.map((work) => work.employeeId).filter(Boolean).map(String))];
  const employees = empIds.length
    ? await Employee.find({ _id: { $in: empIds } }).select("name role department").lean()
    : [];
  const workMap = new Map(works.map((work) => [String(work._id), work]));
  const employeeMap = new Map(employees.map((item) => [String(item._id), item]));
  const attach = (item) => {
    const work = workMap.get(String(item.convertedWorkId));
    if (!work) return;
    const assignee = work.employeeId ? employeeMap.get(String(work.employeeId)) ?? null : null;
    item.convertedWorkSummary = formatConvertedWorkSummary(work, assignee, employee);
  };
  attach(quoteJson);
  for (const version of quoteJson.versions ?? []) attach(version);
  return quoteJson;
}

async function attachConvertedWorkSummaries(quoteJsonList, { employee = null } = {}) {
  const workIds = quoteJsonList.flatMap((quote) => [
    quote.convertedWorkId,
    ...(quote.versions ?? []).map((version) => version.convertedWorkId),
  ]).filter(Boolean);
  if (workIds.length === 0) return quoteJsonList;
  const works = await Work.find({ _id: { $in: workIds } })
    .select("code title service status deadline progress employeeId teamDepartment")
    .lean();
  const empIds = [...new Set(works.map((w) => w.employeeId).filter(Boolean).map(String))];
  const emps = empIds.length
    ? await Employee.find({ _id: { $in: empIds } }).select("name role department").lean()
    : [];
  const workMap = new Map(works.map((w) => [String(w._id), w]));
  const empMap = new Map(emps.map((e) => [String(e._id), e]));

  for (const item of quoteJsonList) {
    for (const target of [item, ...(item.versions ?? [])]) {
      if (!target.convertedWorkId) continue;
      const work = workMap.get(String(target.convertedWorkId));
      if (!work) continue;
      const assignee = work.employeeId ? empMap.get(String(work.employeeId)) || null : null;
      target.convertedWorkSummary = formatConvertedWorkSummary(work, assignee, employee);
    }
  }
  return quoteJsonList;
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
  if (!employee) {
    if (!["DRAFT", "REVISION_REQUESTED", "PENDING_APPROVAL"].includes(quote.status)) {
      throw ApiError.conflict("Only draft, revision-requested, or pending-approval quotations can be edited by Admin");
    }
    return null;
  }
  if (!["DRAFT", "REVISION_REQUESTED"].includes(quote.status)) {
    throw ApiError.conflict("Only editable quotation drafts can be changed");
  }
  const ownerId = String(quote.assignedSalesEmployeeId ?? quote.createdByEmployeeId ?? "");
  if (ownerId && ownerId !== String(employee._id)) {
    throw ApiError.notFound("Quotation not found");
  }
  return employee;
}

function buildQuotationContentFields(body, { existing } = {}) {
  const advancePaymentType = body.advancePaymentType ?? existing?.advancePaymentType ?? "NONE";
  const rawAdvanceValue = Number(body.advancePaymentValue ?? existing?.advancePaymentValue ?? 0);
  const advancePaymentValue = advancePaymentType === "NONE" ? 0 : Math.max(0, Math.trunc(rawAdvanceValue));
  const advancePaymentValueUnit = advancePaymentType === "NONE"
    ? undefined
    : body.advancePaymentValueUnit ?? existing?.advancePaymentValueUnit;
  return {
    title: (body.title ?? existing?.title ?? "").trim(),
    scopeOfWork: (body.scopeOfWork ?? existing?.scopeOfWork ?? "").trim(),
    deliverables: (body.deliverables ?? existing?.deliverables ?? "").trim(),
    estimatedTimeline: (body.estimatedTimeline ?? existing?.estimatedTimeline ?? "").trim(),
    exclusions: (body.exclusions ?? existing?.exclusions ?? "").trim(),
    advancePaymentType,
    advancePaymentValue,
    advancePaymentValueUnit,
    paymentMilestones: (body.paymentMilestones ?? existing?.paymentMilestones ?? "").trim(),
    paymentTerms: (body.paymentTerms ?? existing?.paymentTerms ?? "").trim(),
    termsAndConditions: (body.termsAndConditions ?? existing?.termsAndConditions ?? "").trim(),
  };
}

function assertAdvanceWithinGrandTotal(content, totals) {
  if (
    content.advancePaymentType === "PERCENTAGE" &&
    content.advancePaymentValue > 0 &&
    content.advancePaymentValueUnit !== "BASIS_POINTS"
  ) {
    throw ApiError.badRequest("Percentage advances must be stored in basis points");
  }
  if (content.advancePaymentType === "PERCENTAGE" && content.advancePaymentValue > 10_000) {
    throw ApiError.badRequest("Advance payment percentage cannot exceed 100%");
  }
  if (
    content.advancePaymentType === "FIXED_INR" &&
    content.advancePaymentValue > 0 &&
    content.advancePaymentValueUnit !== "PAISE"
  ) {
    throw ApiError.badRequest("Fixed advances must be stored in paise");
  }
  if (content.advancePaymentType === "FIXED_INR" && content.advancePaymentValue > totals.grandTotalPaise) {
    throw ApiError.badRequest("Fixed advance payment cannot exceed quotation grand total");
  }
}

function getInitialMilestone(acceptedVersion, totalPaise, body) {
  const type = acceptedVersion.advancePaymentType || "NONE";
  const value = Number(acceptedVersion.advancePaymentValue || 0);
  const unit = acceptedVersion.advancePaymentValueUnit;
  const expectedUnit = type === "PERCENTAGE" ? "BASIS_POINTS" : type === "FIXED_INR" ? "PAISE" : undefined;
  if (!Number.isSafeInteger(totalPaise) || totalPaise < 0) {
    throw ApiError.unprocessable("Accepted quotation has an invalid total amount");
  }
  if (type === "NONE" || value === 0) {
    return { amountDuePaise: totalPaise, label: "Full Project Payment", reviewNote: "" };
  }

  if (value > 0 && unit !== expectedUnit) {
    if (body.legacyAdvanceDuePaise === undefined || !body.legacyAdvanceReviewNote) {
      throw ApiError.conflict(
        "This legacy advance has no unit metadata; provide a reviewed advance amount in paise before converting"
      );
    }
    if (body.legacyAdvanceDuePaise > totalPaise) {
      throw ApiError.badRequest("Reviewed legacy advance cannot exceed the accepted quotation total");
    }
    return {
      amountDuePaise: body.legacyAdvanceDuePaise,
      label: "Reviewed Legacy Advance",
      reviewNote: body.legacyAdvanceReviewNote,
    };
  }

  if (body.legacyAdvanceDuePaise !== undefined || body.legacyAdvanceReviewNote) {
    throw ApiError.badRequest("Legacy advance overrides are only accepted for quotations without unit metadata");
  }
  if (type === "PERCENTAGE") {
    let advance;
    try {
      advance = calculateQuotationAdvancePaise({ type, value, unit, totalPaise });
    } catch (error) {
      throw ApiError.unprocessable(error.message);
    }
    return {
      amountDuePaise: advance,
      label: `${Number((value / 100).toFixed(2))}% Advance Payment`,
      reviewNote: "",
    };
  }
  if (type === "FIXED_INR") {
    try {
      return {
        amountDuePaise: calculateQuotationAdvancePaise({ type, value, unit, totalPaise }),
        label: "Advance Payment",
        reviewNote: "",
      };
    } catch (error) {
      throw ApiError.unprocessable(error.message);
    }
  }
  throw ApiError.unprocessable("Accepted quotation has an unsupported advance payment type");
}

async function ensureQuotationPaymentMilestone({ work, quote, version, actor, initialMilestone, totalPaise }) {
  if (!totalPaise) return null;
  const sourceKey = `quotation:${quote._id}:version:${version}:initial-payment`;
  const existing = await PaymentRecord.findOne({ sourceKey });
  if (existing) return existing;
  const existingQuotationMilestone = await PaymentRecord.findOne({
    ...quoteMilestoneFilter(work),
    status: { $ne: "CANCELLED" },
  });
  if (existingQuotationMilestone) {
    await reserveWorkScheduleDelta(work._id, 0);
    return existingQuotationMilestone;
  }
  if (!initialMilestone.amountDuePaise) return null;

  await reserveWorkScheduleDelta(work._id, initialMilestone.amountDuePaise);
  try {
    return await PaymentRecord.create({
      sourceKey,
      workId: work._id,
      workCode: work.code,
      quotationId: quote._id,
      quotationNumber: quote.quotationNumber,
      quotationVersion: version,
      leadId: work.leadId,
      clientId: work.clientId,
      clientName: work.clientName,
      salesEmployeeId: work.salesEmployeeId,
      executionEmployeeId: work.employeeId,
      approvedTotalPaise: totalPaise,
      paymentMilestone: initialMilestone.label,
      amountDuePaise: initialMilestone.amountDuePaise,
      status: "UNPAID",
      notes: [initialMilestone.reviewNote, acceptedVersionNotes(quote, version)].filter(Boolean).join(" · "),
      auditHistory: [
        {
          action: "AUTO_CREATED_FROM_CONVERSION",
          actorId: actor._id,
          actorName: actor.name || "Master Admin",
          amountPaise: initialMilestone.amountDuePaise,
          note: [
            `Generated from ${quote.quotationNumber} v${version}`,
            initialMilestone.reviewNote ? `Legacy advance review: ${initialMilestone.reviewNote}` : "",
          ].filter(Boolean).join(" · "),
        },
      ],
    });
  } catch (error) {
    await reserveWorkScheduleDelta(work._id, -initialMilestone.amountDuePaise);
    if (error?.code === 11000) {
      const duplicate = await PaymentRecord.findOne({ sourceKey });
      if (duplicate) return duplicate;
    }
    throw error;
  }
}

function acceptedVersionNotes(quote, version) {
  return quotationVersion(quote, version)?.paymentMilestones || "";
}

async function assertLeadOpenForQuotation(lead) {
  if (!lead) return;
  if (lead.dealStatus === "CLOSED_LOST") {
    throw ApiError.conflict("This deal is closed lost; Master Admin must reopen it before continuing quotations");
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
    title: quote.title || "",
    preparedByName: quote.preparedByName || "",
    scopeOfWork: quote.scopeOfWork || "",
    deliverables: quote.deliverables || "",
    estimatedTimeline: quote.estimatedTimeline || "",
    exclusions: quote.exclusions || "",
    advancePaymentType: quote.advancePaymentType || "NONE",
    advancePaymentValue: quote.advancePaymentValue || 0,
    advancePaymentValueUnit: quote.advancePaymentValueUnit,
    paymentMilestones: quote.paymentMilestones || "",
    lineItems: quote.lineItems.map((item) => item?.toObject?.() ?? item),
    totals: quote.totals?.toObject?.() ?? quote.totals,
    clientDetails: quote.clientDetails?.toObject?.() ?? quote.clientDetails,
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
    sentVersion: quote.sentVersion,
    sentReference: quote.sentReference || "",
    sentNote: quote.sentNote || "",
    rejectionType: quote.rejectionType,
    rejectionCategory: quote.rejectionCategory || "",
    rejectionReason: quote.rejectionReason,
    revisionReason: quote.revisionReason,
    revisionRequestedAt: quote.revisionRequestedAt,
    revisionRequestedBy: quote.revisionRequestedBy,
    customerDecisionStatus: quote.customerDecisionStatus ?? "NOT_SENT",
    customerDecisionVerificationStatus: quote.customerDecisionVerificationStatus ?? "NONE",
    customerDecisionVerifiedAt: quote.customerDecisionVerifiedAt,
    customerDecisionVerifiedBy: quote.customerDecisionVerifiedBy,
    customerDecisionVerifiedByName: quote.customerDecisionVerifiedByName,
    customerDecisionVerificationNote: quote.customerDecisionVerificationNote || "",
    customerDecision: quote.customerDecision?.toObject?.() ?? quote.customerDecision,
    convertedWorkId: quote.convertedWorkId,
    convertedWorkCode: quote.convertedWorkCode,
    convertedAt: quote.convertedAt,
    capturedAt: new Date(),
  };
}

function quotationVersion(quote, version) {
  const requested = Number(version ?? quote.version);
  if (!Number.isInteger(requested) || requested < 1 || requested > quote.version) return null;
  return requested === quote.version
    ? currentVersionSnapshot(quote)
    : quote.versions.find((item) => item.version === requested) ?? null;
}

function activeSentQuotationVersion(quote) {
  const snapshots = [
    ...(quote.versions ?? []).map((item) => item?.toObject?.() ?? item),
    currentVersionSnapshot(quote),
  ];
  const latestSent = snapshots
    .filter((item) => item.approvalStatus === "APPROVED" && (item.sentAt || item.sentVersion === item.version))
    .sort((a, b) => b.version - a.version)[0];
  if (
    !latestSent ||
    latestSent.status !== "SENT" ||
    (latestSent.customerDecisionStatus && latestSent.customerDecisionStatus !== "SENT") ||
    new Date(latestSent.validUntil).getTime() < Date.now()
  ) return null;
  if ((quote.customerDecisionHistory ?? []).some((decision) => decision.quotationVersion === latestSent.version)) return null;
  return latestSent;
}

function acceptedQuotationVersion(quote, version) {
  const snapshot = quotationVersion(quote, version);
  if (
    !snapshot ||
    snapshot.approvalStatus !== "APPROVED" ||
    snapshot.status !== "ACCEPTED" ||
    snapshot.customerDecisionStatus !== "ACCEPTED" ||
    snapshot.customerDecision?.outcome !== "ACCEPTED"
  ) return null;
  return snapshot;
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
  const employee = req.user.role === "EMPLOYEE" ? await requireSalesEmployee(req) : null;
  const filter = {};
  if (employee) {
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
  if (query.awaitingWorkAssignment === "true") {
    const unassignedWorkIds = await Work.distinct("_id", {
      $or: [{ status: "UNASSIGNED" }, { employeeId: null }],
    });
    const awaitingAssignmentFilter = {
      $and: [
        { $or: [{ status: "ACCEPTED" }, { customerDecisionStatus: "ACCEPTED" }] },
        { $or: [{ convertedWorkId: null }, { convertedWorkId: { $in: unassignedWorkIds } }] },
      ],
    };
    if (filter.$and) filter.$and.push(awaitingAssignmentFilter);
    else filter.$and = [awaitingAssignmentFilter];
  }
  if (query.search) {
    const pattern = new RegExp(escapeRegex(query.search), "i");
    const searchFilter = { $or: [
      { quotationNumber: pattern },
      { title: pattern },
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
  const serialized = quotes.map((quote) => serializedQuote(quote, Boolean(employee)));
  await attachConvertedWorkSummaries(serialized, { employee });
  return sendSuccess(res, serialized, {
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
  await assertLeadOpenForQuotation(lead);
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
  const contentFields = buildQuotationContentFields(req.body);
  assertAdvanceWithinGrandTotal(contentFields, totals);

  const quote = new Quotation({
    leadId: lead?._id,
    leadCode: lead?.code,
    followUpId: req.body.followUpId || undefined,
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
    preparedByName: req.user.name ?? employee?.name ?? "User",
    creationIdempotencyKey: idempotencyKey,
    status: "DRAFT",
    approvalStatus: "NOT_SUBMITTED",
    ...contentFields,
    lineItems,
    totals,
    validFrom: new Date(req.body.validFrom),
    validUntil: new Date(req.body.validUntil),
    currency: "INR",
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
  const data = await attachConvertedWorkSummary(serializedQuote(quote, Boolean(employee)), { employee });
  return sendSuccess(res, data);
});

/** PATCH /api/quotations/:id — draft or Admin pre-approval edit; totals are recalculated. */
export const updateQuotationDraft = asyncHandler(async (req, res) => {
  const quote = await findQuote(req.params.id);
  const employee = await assertCanEdit(req, quote);
  if (quote.leadId) {
    const lead = await Lead.findById(quote.leadId).select("dealStatus");
    await assertLeadOpenForQuotation(lead);
  }
  const { lineItems, totals } = await resolveLineItems(req.body.lineItems);
  const contentFields = buildQuotationContentFields(req.body, { existing: quote });
  assertAdvanceWithinGrandTotal(contentFields, totals);

  const editedByAdminBeforeApproval = !employee && quote.status === "PENDING_APPROVAL";
  const auditNote = editedByAdminBeforeApproval
    ? `Edited by ${req.user.name || "Master Admin"} while pending approval (total INR ${(totals.grandTotalPaise / 100).toFixed(2)})`
    : undefined;

  const updated = await Quotation.findOneAndUpdate(
    { _id: quote._id, version: quote.version, status: quote.status },
    {
      $set: {
        ...contentFields,
        lineItems,
        totals,
        validFrom: new Date(req.body.validFrom),
        validUntil: new Date(req.body.validUntil),
        currency: "INR",
        ...(employee ? {} : { internalNotes: req.body.internalNotes }),
      },
      $push: {
        history: userHistory(
          req,
          editedByAdminBeforeApproval ? "admin_edited_before_approval" : "draft_updated",
          quote.version,
          {
            fromStatus: quote.status,
            toStatus: quote.status,
            ...(auditNote ? { note: auditNote } : {}),
          }
        ),
      },
    },
    { new: true, runValidators: true }
  );
  if (!updated) throw ApiError.conflict("Quotation changed while it was being edited; reload and retry");
  emitEvent("quotation:updated", {
    id: String(updated._id),
    leadId: updated.leadId ? String(updated.leadId) : undefined,
    status: updated.status,
  });
  return sendSuccess(res, serializedQuote(updated, Boolean(employee)));
});

/** POST /api/quotations/:id/submit */
export const submitQuotation = asyncHandler(async (req, res) => {
  const quote = await findQuote(req.params.id);
  const employee = await assertQuoteAccess(req, quote);
  if (quote.leadId) {
    const lead = await Lead.findById(quote.leadId).select("dealStatus");
    await assertLeadOpenForQuotation(lead);
  }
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
      changeRequestDetails: 1,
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
  const quote = await findQuote(req.params.id);
  const employee = await assertQuoteAccess(req, quote);
  const acceptedPriorVersion = (quote.versions ?? []).some((version) =>
    version.customerDecisionStatus === "ACCEPTED" ||
    version.customerDecision?.outcome === "ACCEPTED" ||
    version.convertedWorkId
  );
  if (acceptedPriorVersion) {
    throw ApiError.conflict("An earlier quotation version was accepted or assigned; Master Admin must resolve it before sending this revision");
  }
  if (quote.leadId) {
    const lead = await Lead.findById(quote.leadId).select("dealStatus");
    await assertLeadOpenForQuotation(lead);
  }
  if (quote.validUntil < new Date()) throw ApiError.conflict("An expired quotation cannot be sent");
  const now = new Date();
  const sentReference = req.body.sentReference?.trim() || "";
  const sentNote = req.body.sentNote?.trim() || "";
  const result = await applyTransition(quote, req, {
    action: "sent_to_customer",
    targetStatus: "SENT",
    allowedStatuses: ["APPROVED"],
    set: {
      status: "SENT",
      customerDecisionStatus: "SENT",
      customerDecisionVerificationStatus: "NONE",
      sentAt: now,
      sentBy: req.user._id,
      sentByName: req.user.name || employee?.name || "User",
      sentMethod: req.body.sentMethod,
      sentReference,
      sentNote,
      sentVersion: quote.version,
    },
    note: [req.body.sentMethod, sentReference, sentNote].filter(Boolean).join(" · ") || undefined,
  });
  if (result.changed && quote.leadId) {
    await Lead.updateOne(
      { _id: quote.leadId },
      {
        $push: {
          activity: {
            label: `Quotation ${quote.quotationNumber} sent to customer`,
            description: `v${quote.version} via ${req.body.sentMethod.replaceAll("_", " ")}${sentReference ? ` · ${sentReference}` : ""}`,
            actor: req.user.name ?? "Team Member",
            timestamp: now,
            icon: "send",
          },
        },
      }
    );
    if (employee) {
      await notifyOnce(`quotation:${quote._id}:v${quote.version}:sent`, {
        title: "Quotation sent to customer",
        description: `${employee.name} sent ${quote.quotationNumber} v${quote.version} via ${req.body.sentMethod.replaceAll("_", " ")}`,
        category: "Work",
        href: `/master-admin/quotations/${quote._id}`,
      });
    }
  }
  return sendSuccess(res, serializedQuote(result.quote, Boolean(employee)));
});

/** POST /api/quotations/:id/customer-decision — Customer outcome; employee reports of acceptance require Admin verification before conversion. */
export const recordCustomerDecision = asyncHandler(async (req, res) => {
  const quote = await findQuote(req.params.id);
  const employee = await assertQuoteAccess(req, quote);
  if (quote.leadId) {
    const lead = await Lead.findById(quote.leadId).select("dealStatus");
    await assertLeadOpenForQuotation(lead);
  }
  const decision = req.body.decision;
  const targetVersion = Number(req.body.version ?? quote.version);
  const targetSnapshot = quotationVersion(quote, targetVersion);
  if (!targetSnapshot) throw ApiError.notFound("Quotation version not found");
  const idempotencyKey = requireIdempotencyKey(req);

  if (quote.history.some((entry) => entry.idempotencyKey === idempotencyKey)) {
    return sendSuccess(res, serializedQuote(quote, Boolean(employee)));
  }
  if (targetSnapshot.approvalStatus !== "APPROVED") {
    throw ApiError.conflict("Quotation must be internally approved before recording a customer decision");
  }
  const priorDecision = (quote.customerDecisionHistory ?? []).find(
    (item) => item.quotationVersion === targetVersion
  );
  if (priorDecision || targetSnapshot.customerDecision) {
    if ((priorDecision?.outcome ?? targetSnapshot.customerDecision?.outcome) === decision) {
      return sendSuccess(res, serializedQuote(quote, Boolean(employee)));
    }
    throw ApiError.conflict("A customer decision is already recorded for this quotation version");
  }
  const activeSent = activeSentQuotationVersion(quote);
  if (
    targetSnapshot.status !== "SENT" ||
    !activeSent ||
    activeSent.version !== targetVersion ||
    new Date(targetSnapshot.validUntil).getTime() < Date.now()
  ) {
    throw ApiError.conflict("Customer response can only be recorded for the current, valid sent quotation version");
  }

  const now = new Date();
  let decidedAt = now;
  if (req.body.decidedAt) {
    const parsedDecided = new Date(req.body.decidedAt);
    if (Number.isNaN(parsedDecided.getTime())) {
      throw ApiError.badRequest("Invalid customer decision date");
    }
    decidedAt = parsedDecided;
  }
  let parsedFollowUpDate;
  if (req.body.followUpDate) {
    parsedFollowUpDate = new Date(req.body.followUpDate);
    if (Number.isNaN(parsedFollowUpDate.getTime())) {
      throw ApiError.badRequest("Invalid next follow-up date");
    }
  }
  const evidenceType = req.body.evidenceType || "OTHER";
  const evidenceReference = req.body.evidenceReference?.trim() || "";
  const note = req.body.note?.trim() || "";
  const rejectionCategory = req.body.rejectionCategory?.trim() || "";
  const requestedChanges = req.body.requestedChanges?.trim() || "";
  const negotiationRequired = Boolean(req.body.negotiationRequired);
  const verificationStatus =
    decision === "ACCEPTED"
      ? (employee ? "PENDING_VERIFICATION" : "VERIFIED")
      : "NONE";
  const decisionRecord = {
    outcome: decision,
    evidenceType,
    evidenceReference,
    note,
    negotiationRequired,
    followUpDate: parsedFollowUpDate,
    decidedAt,
    recordedBy: req.user._id,
    recordedByName: `${req.user.name ?? (employee ? "Employee" : "Admin")}${employee ? " (Employee report)" : ""}`,
    quotationVersion: targetVersion,
  };

  const targetStatus =
    decision === "ACCEPTED"
      ? "ACCEPTED"
      : decision === "REJECTED"
        ? "REJECTED"
        : "REVISION_REQUESTED";

  const isCurrentVersion = targetVersion === quote.version;
  const setFields = isCurrentVersion
    ? {
        status: targetStatus,
        customerDecisionStatus: decision,
        customerDecisionVerificationStatus: verificationStatus,
        ...(!employee && decision === "ACCEPTED" ? {
          customerDecisionVerifiedAt: now,
          customerDecisionVerifiedBy: req.user._id,
          customerDecisionVerifiedByName: req.user.name ?? "Master Admin",
          customerDecisionVerificationNote: note,
        } : {}),
        customerDecision: decisionRecord,
        ...(decision === "REJECTED" ? {
          rejectionType: "CUSTOMER",
          rejectionCategory,
          rejectionReason: note || rejectionCategory || "Customer rejected quotation",
        } : {}),
        ...(decision === "CHANGES_REQUESTED" ? {
          revisionReason: requestedChanges || note || "Customer requested changes",
          revisionRequestedAt: now,
          revisionRequestedBy: req.user._id,
          changeRequestDetails: {
            requestedAmountPaise: req.body.requestedAmountPaise,
            requestedChanges: requestedChanges || note,
            followUpDate: parsedFollowUpDate,
          },
        } : {}),
      }
    : {
        "versions.$.status": targetStatus,
        "versions.$.customerDecisionStatus": decision,
        "versions.$.customerDecisionVerificationStatus": verificationStatus,
        "versions.$.customerDecision": decisionRecord,
        ...(!employee && decision === "ACCEPTED" ? {
          "versions.$.customerDecisionVerifiedAt": now,
          "versions.$.customerDecisionVerifiedBy": req.user._id,
          "versions.$.customerDecisionVerifiedByName": req.user.name ?? "Master Admin",
          "versions.$.customerDecisionVerificationNote": note,
        } : {}),
        ...(decision === "REJECTED" ? {
          "versions.$.rejectionType": "CUSTOMER",
          "versions.$.rejectionCategory": rejectionCategory,
          "versions.$.rejectionReason": note || rejectionCategory || "Customer rejected quotation",
        } : {}),
      };
  const update = {
    $set: setFields,
    $push: {
      customerDecisionHistory: decisionRecord,
      history: userHistory(req, `customer_${decision.toLowerCase()}`, targetVersion, {
        fromStatus: "SENT",
        toStatus: targetStatus,
        note: [
          employee ? "Reported by employee" : "Verified by Admin",
          rejectionCategory,
          evidenceType,
          evidenceReference,
          requestedChanges || note,
        ].filter(Boolean).join(" · "),
        idempotencyKey,
      }),
    },
  };
  const filter = isCurrentVersion
    ? { _id: quote._id, version: targetVersion, status: "SENT" }
    : {
        _id: quote._id,
        version: quote.version,
        sentAt: null,
        versions: {
          $elemMatch: {
            version: targetVersion,
            status: "SENT",
            approvalStatus: "APPROVED",
            validUntil: { $gte: now },
            customerDecisionStatus: { $in: ["SENT", null] },
          },
        },
      };
  const updated = await Quotation.findOneAndUpdate(
    filter,
    update,
    { new: true, runValidators: true }
  );

  if (!updated) {
    const latest = await Quotation.findById(quote._id);
    if (latest?.history.some((entry) => entry.idempotencyKey === idempotencyKey)) {
      return sendSuccess(res, serializedQuote(latest, Boolean(employee)));
    }
    throw ApiError.conflict("Quotation changed while recording customer decision; reload and retry");
  }

  if (updated.leadId) {
    const decisionText = decision === "ACCEPTED"
      ? (employee ? "Customer acceptance reported by employee (pending verification)" : "Customer acceptance confirmed")
      : decision === "REJECTED"
        ? `Customer rejected (${rejectionCategory || "No category"})`
        : "Customer requested quotation changes";
    await Lead.updateOne(
      { _id: updated.leadId },
      {
        $push: {
          activity: {
            label: `${updated.quotationNumber} v${updated.version} · ${decisionText}`,
            description: requestedChanges || note || evidenceReference || "",
            actor: req.user.name ?? "Team Member",
            timestamp: now,
            icon: decision === "ACCEPTED" ? "check" : "file-text",
          },
        },
      }
    );
  }

  const employeeId = employeeNotificationId(updated);
  if (employee) {
    await notifyOnce(`quotation:${updated._id}:v${updated.version}:customer-report-${decision}`, {
      title:
        decision === "ACCEPTED"
          ? "Customer acceptance reported — verify to convert"
          : decision === "REJECTED"
            ? "Customer rejected quotation"
            : "Customer requested quotation changes",
      description: `${updated.quotationNumber} v${targetVersion}${requestedChanges || note ? `: ${(requestedChanges || note).slice(0, 120)}` : ""}`,
      category: "Work",
      href: `/master-admin/quotations/${updated._id}`,
    });
  } else if (employeeId) {
    await notifyEmployeeOnce(employeeId, `quotation:${updated._id}:v${updated.version}:customer-${decision}`, {
      title: `Customer ${decision === "ACCEPTED" ? "accepted" : decision === "REJECTED" ? "rejected" : "requested changes on"} quotation`,
      description: `${updated.quotationNumber} v${targetVersion}${note ? `: ${note.slice(0, 120)}` : ""}`,
      href: `/employee/quotations/${updated._id}`,
    });
  }

  emitEvent("quotation:updated", {
    id: String(updated._id),
    leadId: updated.leadId ? String(updated.leadId) : undefined,
    status: updated.status,
    quotationVersion: targetVersion,
  });
  return sendSuccess(res, serializedQuote(updated, Boolean(employee)));
});

/** POST /api/quotations/:id/verify-customer-decision — Admin verifies employee-reported customer acceptance before Work Order conversion. */
export const verifyCustomerDecision = asyncHandler(async (req, res) => {
  if (!isAdmin(req.user)) throw ApiError.forbidden("Only Admin or Master Admin can verify customer acceptance");
  const quote = await findQuote(req.params.id);
  const targetVersion = Number(req.body.version ?? quote.version);
  const targetSnapshot = acceptedQuotationVersion(quote, targetVersion);
  if (!targetSnapshot) {
    throw ApiError.conflict("Only a customer-accepted quotation version can be verified for Work Order assignment");
  }
  const idempotencyKey = requireIdempotencyKey(req);

  if (quote.history.some((entry) => entry.idempotencyKey === idempotencyKey)) {
    return sendSuccess(res, serializedQuote(quote));
  }
  if (targetSnapshot.customerDecisionVerificationStatus === "VERIFIED") {
    return sendSuccess(res, serializedQuote(quote));
  }

  const now = new Date();
  const note = req.body.note?.trim() || "";
  const evidenceReference = req.body.evidenceReference?.trim() || targetSnapshot.customerDecision?.evidenceReference || "";
  const isCurrentVersion = targetVersion === quote.version;
  const setFields = isCurrentVersion
    ? {
        customerDecisionVerificationStatus: "VERIFIED",
        customerDecisionVerifiedAt: now,
        customerDecisionVerifiedBy: req.user._id,
        customerDecisionVerifiedByName: req.user.name ?? "Master Admin",
        customerDecisionVerificationNote: note,
        ...(evidenceReference ? { "customerDecision.evidenceReference": evidenceReference } : {}),
      }
    : {
        "versions.$.customerDecisionVerificationStatus": "VERIFIED",
        "versions.$.customerDecisionVerifiedAt": now,
        "versions.$.customerDecisionVerifiedBy": req.user._id,
        "versions.$.customerDecisionVerifiedByName": req.user.name ?? "Master Admin",
        "versions.$.customerDecisionVerificationNote": note,
        ...(evidenceReference ? { "versions.$.customerDecision.evidenceReference": evidenceReference } : {}),
      };
  const updated = await Quotation.findOneAndUpdate(
    isCurrentVersion
      ? { _id: quote._id, version: targetVersion, status: "ACCEPTED", customerDecisionStatus: "ACCEPTED" }
      : {
          _id: quote._id,
          version: quote.version,
          versions: {
            $elemMatch: {
              version: targetVersion,
              status: "ACCEPTED",
              customerDecisionStatus: "ACCEPTED",
              customerDecisionVerificationStatus: "PENDING_VERIFICATION",
            },
          },
        },
    {
      $set: setFields,
      $push: {
        history: userHistory(req, "customer_acceptance_verified", targetVersion, {
          fromStatus: "ACCEPTED",
          toStatus: "ACCEPTED",
          note: [evidenceReference, note].filter(Boolean).join(" · ") || "Verified by Master Admin",
          idempotencyKey,
        }),
      },
    },
    { new: true, runValidators: true }
  );
  if (!updated) throw ApiError.conflict("Quotation changed while verifying customer decision; reload and retry");

  if (updated.leadId) {
    await Lead.updateOne(
      { _id: updated.leadId },
      {
        $push: {
          activity: {
            label: `Customer acceptance verified for ${updated.quotationNumber}`,
            description: note || "Ready for Work Order conversion",
            actor: req.user.name ?? "Master Admin",
            timestamp: now,
            icon: "shield-check",
          },
        },
      }
    );
  }
  const employeeId = employeeNotificationId(updated);
  if (employeeId) {
    await notifyEmployeeOnce(employeeId, `quotation:${updated._id}:v${updated.version}:verified`, {
      title: "Customer acceptance verified",
      description: `${updated.quotationNumber} v${targetVersion} is confirmed and ready for Work Order assignment.`,
      href: `/employee/quotations/${updated._id}`,
    });
  }
  emitEvent("quotation:updated", {
    id: String(updated._id),
    leadId: updated.leadId ? String(updated.leadId) : undefined,
    status: updated.status,
    customerDecisionVerificationStatus: updated.customerDecisionVerificationStatus,
    quotationVersion: targetVersion,
  });
  const verifiedJson = await attachConvertedWorkSummary(serializedQuote(updated));
  return sendSuccess(res, verifiedJson);
});

/** POST /api/quotations/:id/convert-to-work — converts an internally approved & customer-accepted quote to a Work Order. */
export const convertQuotationToWork = asyncHandler(async (req, res) => {
  if (!isMasterAdmin(req.user)) throw ApiError.forbidden("Only Master Admin can convert quotations to Work Orders");
  const idempotencyKey = requireIdempotencyKey(req);
  const quote = await findQuote(req.params.id);
  const targetVersion = Number(req.body.version ?? quote.version);
  const acceptedVersion = acceptedQuotationVersion(quote, targetVersion);
  if (!acceptedVersion) {
    throw ApiError.conflict("Work can only be assigned from the exact customer-accepted quotation version");
  }
  if (acceptedVersion.customerDecisionVerificationStatus !== "VERIFIED") {
    throw ApiError.conflict("Master Admin must confirm customer acceptance before assigning Work");
  }
  const grandTotalPaise = Number(acceptedVersion.totals?.grandTotalPaise || 0);
  const initialMilestone = getInitialMilestone(acceptedVersion, grandTotalPaise, req.body);
  const isCurrentVersion = targetVersion === quote.version;
  const targetWorkId = acceptedVersion.convertedWorkId;
  const existingConversion = quote.history.some(
    (entry) =>
      entry.action === "converted_to_work" &&
      entry.version === targetVersion &&
      entry.idempotencyKey === idempotencyKey
  );
  if (targetWorkId) {
    if (existingConversion) {
      const existingWork = await Work.findById(targetWorkId);
      if (existingWork) {
        await ensureQuotationPaymentMilestone({
          work: existingWork,
          quote,
          version: targetVersion,
          actor: req.user,
          initialMilestone,
          totalPaise: grandTotalPaise,
        });
      }
      const quoteData = await attachConvertedWorkSummary(serializedQuote(quote));
      return sendSuccess(res, {
        work: existingWork ? existingWork.toJSON() : { id: String(targetWorkId), code: acceptedVersion.convertedWorkCode },
        quotation: quoteData,
        workRoute: `/master-admin/work/${targetWorkId}`,
      });
    }
    throw ApiError.conflict(
      `Quotation ${quote.quotationNumber} v${targetVersion} has already been converted to Work Order ${acceptedVersion.convertedWorkCode || targetWorkId}`
    );
  }
  if (quote.leadId) {
    const leadState = await Lead.findById(quote.leadId).select("dealStatus");
    if (leadState?.dealStatus === "CLOSED_LOST") {
      throw ApiError.conflict("Cannot convert a quotation belonging to a closed-lost deal");
    }
  }
  if (!Array.isArray(acceptedVersion.lineItems) || acceptedVersion.lineItems.length === 0) {
    throw ApiError.unprocessable("Quotation must have at least one service line item to convert to Work Order");
  }

  const parsedDeadline = new Date(req.body.deadline);
  if (Number.isNaN(parsedDeadline.getTime())) {
    throw ApiError.badRequest("A valid target deadline is required");
  }
  const parsedStart = req.body.startDate ? new Date(req.body.startDate) : new Date();
  if (Number.isNaN(parsedStart.getTime())) {
    throw ApiError.badRequest("Invalid start date");
  }
  if (parsedDeadline < parsedStart) {
    throw ApiError.badRequest("Target deadline cannot be earlier than the start date");
  }

  const client = quote.clientId ? await Client.findById(quote.clientId) : null;
  if (!client || !client.name?.trim() || !client.phone?.trim()) {
    throw ApiError.unprocessable("Complete client details (name and phone) are required before converting to Work Order");
  }

  if (!req.body.employeeId) {
    throw ApiError.badRequest("An active Execution Employee must be selected");
  }
  const execEmployee = await Employee.findById(req.body.employeeId);
  if (!execEmployee || !execEmployee.isActive) {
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

  const defaultScope = acceptedVersion.lineItems
    .map((item) => `${item.serviceName}${item.description ? `: ${item.description}` : ""}`)
    .join("\n")
    .slice(0, 5000);
  const serviceSummary = req.body.service?.trim()
    || acceptedVersion.lineItems.map((item) => item.serviceName).filter(Boolean).join(", ").slice(0, 150)
    || lead?.service
    || "Agency Service";

  const extraNotes = [
    req.body.estimatedTimeline?.trim() ? `Timeline: ${req.body.estimatedTimeline.trim()}` : "",
    req.body.notes?.trim() || "",
  ].filter(Boolean).join("\n");

  const workPayload = {
    leadId: lead?._id ?? quote.leadId ?? undefined,
    quotationId: quote._id,
    quotationNumber: quote.quotationNumber,
    quotationVersion: targetVersion,
    acceptedAmountPaise: acceptedVersion.totals.grandTotalPaise,
    salesEmployeeId,
    clientId: client._id,
    clientName: client.company || client.name,
    employeeId: execEmployee._id,
    projectId: project?._id,
    teamDepartment: req.body.teamDepartment?.trim() || execEmployee?.department || "",
    title: req.body.title,
    description: req.body.description?.trim() || extraNotes || defaultScope,
    scope: req.body.scope?.trim() || acceptedVersion.scopeOfWork || defaultScope,
    deliverables: req.body.deliverables?.trim() || acceptedVersion.deliverables || "",
    service: serviceSummary,
    priority: req.body.priority ?? lead?.priority ?? "MEDIUM",
    startDate: parsedStart,
    deadline: parsedDeadline,
    status: "ASSIGNED",
  };

  let createdWork = null;
  let claimedQuote = null;

  async function runConversion(session = null) {
    const workDoc = new Work(workPayload);
    workDoc.log("Work Order Created from Quotation", actor, `Converted from ${quote.quotationNumber} v${targetVersion}`);
    if (execEmployee) workDoc.log(`Execution assigned to ${execEmployee.name}`, actor);
    await workDoc.save(session ? { session } : undefined);
    createdWork = workDoc;

    const quoteUpdateOpts = { new: true, runValidators: true, ...(session ? { session } : {}) };
    claimedQuote = await Quotation.findOneAndUpdate(
      isCurrentVersion
        ? {
            _id: quote._id,
            version: targetVersion,
            status: "ACCEPTED",
            customerDecisionStatus: "ACCEPTED",
            customerDecisionVerificationStatus: "VERIFIED",
            convertedWorkId: null,
          }
        : {
            _id: quote._id,
            version: quote.version,
            versions: {
              $elemMatch: {
                version: targetVersion,
                status: "ACCEPTED",
                customerDecisionStatus: "ACCEPTED",
                customerDecisionVerificationStatus: "VERIFIED",
                convertedWorkId: null,
              },
            },
          },
      {
        $set: {
          ...(isCurrentVersion
            ? {
                convertedWorkId: workDoc._id,
                convertedWorkCode: workDoc.code,
                convertedAt: now,
                convertedBy: req.user._id,
                convertedByName: actor,
              }
            : {
                "versions.$.convertedWorkId": workDoc._id,
                "versions.$.convertedWorkCode": workDoc.code,
                "versions.$.convertedAt": now,
              }),
        },
        $push: {
          history: userHistory(req, "converted_to_work", targetVersion, {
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
      lead.dealStatus = "WON";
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
        (e) => e.action === "converted_to_work" && e.version === targetVersion && e.idempotencyKey === idempotencyKey
      );
      const latestVersion = latestQuote ? quotationVersion(latestQuote, targetVersion) : null;
      if (replay && latestVersion?.convertedWorkId) {
        const replayWork = await Work.findById(latestVersion.convertedWorkId);
        return sendSuccess(res, {
          work: replayWork ? replayWork.toJSON() : { id: String(latestVersion.convertedWorkId), code: latestVersion.convertedWorkCode },
          quotation: serializedQuote(latestQuote),
          workRoute: `/master-admin/work/${latestVersion.convertedWorkId}`,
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
      description: `${quote.quotationNumber} v${targetVersion} → ${createdWork.code}`,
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
  upsertWorkConversation(createdWork, req.user?._id).catch(() => {});

  await ensureQuotationPaymentMilestone({
    work: createdWork,
    quote: claimedQuote,
    version: targetVersion,
    actor: req.user,
    initialMilestone,
    totalPaise: grandTotalPaise,
  });

  emitEvent("work:new", createdWork.toJSON());
  emitEvent("quotation:updated", { id: String(claimedQuote._id), convertedWorkId: String(createdWork._id) });
  if (lead) {
    emitEvent("lead:updated", { id: String(lead._id), dealStatus: "WON" });
  }

  const enrichedQuote = await attachConvertedWorkSummary(serializedQuote(claimedQuote));
  return sendCreated(res, {
    work: createdWork.toJSON(),
    quotation: enrichedQuote,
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
  if (quote.leadId) {
    const lead = await Lead.findById(quote.leadId).select("dealStatus");
    await assertLeadOpenForQuotation(lead);
  }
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
        customerDecisionVerificationStatus: "NONE",
      },
      $unset: {
        approvedAt: 1,
        approvedBy: 1,
        approvedByName: 1,
        sentAt: 1,
        sentBy: 1,
        sentByName: 1,
        sentMethod: 1,
        sentReference: 1,
        sentNote: 1,
        sentVersion: 1,
        rejectionType: 1,
        rejectionCategory: 1,
        rejectionReason: 1,
        revisionReason: 1,
        revisionRequestedAt: 1,
        revisionRequestedBy: 1,
        changeRequestDetails: 1,
        customerDecisionVerifiedAt: 1,
        customerDecisionVerifiedBy: 1,
        customerDecisionVerifiedByName: 1,
        customerDecisionVerificationNote: 1,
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
  const rawVersion = q(req).version;
  const requestedVersion = rawVersion === undefined ? quote.version : Number(rawVersion);
  if (!Number.isInteger(requestedVersion) || requestedVersion < 1 || requestedVersion > quote.version) {
    throw ApiError.notFound("Quotation version not found");
  }
  const snapshot = requestedVersion === quote.version
    ? currentVersionSnapshot(quote)
    : quote.versions.find((item) => item.version === requestedVersion);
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

/**
 * POST /api/leads/:id/follow-ups-with-quotation
 * Orchestrates Follow-up recording + Quotation Draft create/update (+ optional submit for approval)
 * with idempotent partial-failure recovery and no replica-set requirement.
 */
export const createFollowUpWithQuotation = asyncHandler(async (req, res) => {
  const idempotencyKey = requireIdempotencyKey(req);
  const employee = req.user?.role === "EMPLOYEE" ? await requireSalesEmployee(req) : null;
  if (req.user?.role !== "EMPLOYEE" && !isAdmin(req.user)) {
    throw ApiError.forbidden("Not authorized to record follow-ups with quotations");
  }

  const lookupQuery = isObjectId(req.params.id)
    ? { _id: req.params.id }
    : { code: String(req.params.id).trim().toUpperCase() };
  const lead = await Lead.findOne(lookupQuery);
  if (!lead) throw ApiError.notFound("Lead not found");
  if (employee && String(lead.assignedEmployeeId ?? "") !== String(employee._id)) {
    throw ApiError.notFound("Lead not found");
  }
  await assertLeadOpenForQuotation(lead);

  const client = lead.clientId ? await Client.findById(lead.clientId) : null;
  if (!client) throw ApiError.badRequest("A valid client is required on this lead");

  // 1. Validate & resolve quotation payload BEFORE mutating Follow-up or Lead state.
  const qInput = req.body.quotation;
  const { lineItems, totals } = await resolveLineItems(qInput.lineItems);
  const contentFields = buildQuotationContentFields(qInput);
  assertAdvanceWithinGrandTotal(contentFields, totals);

  let existingDraft = null;
  if (qInput.draftId) {
    existingDraft = await Quotation.findById(qInput.draftId);
    if (!existingDraft || String(existingDraft.leadId ?? "") !== String(lead._id)) {
      throw ApiError.notFound("Selected quotation draft was not found for this lead");
    }
    await assertCanEdit(req, existingDraft);
  }

  let assignedSalesEmployeeId = employee?._id ?? qInput.assignedSalesEmployeeId;
  if (!employee && !assignedSalesEmployeeId && lead.assignedEmployeeId) {
    const leadOwner = await Employee.findById(lead.assignedEmployeeId).select("isActive");
    if (leadOwner?.isActive) assignedSalesEmployeeId = leadOwner._id;
  }

  // 2. Persist or reuse Follow-up cleanly so quotation failures never duplicate follow-up attempts.
  let followUp = null;
  const existingFollowUpId = req.body.existingFollowUpId?.trim();
  if (existingFollowUpId) {
    followUp = await LeadFollowUp.findOne({ _id: existingFollowUpId, leadId: lead._id });
    if (!followUp) throw ApiError.notFound("Previously saved follow-up record was not found");
  } else {
    const ownerEmployeeId = employee?._id ?? lead.assignedEmployeeId;
    if (!ownerEmployeeId) {
      throw ApiError.badRequest("Lead must be assigned to an employee before logging a follow-up");
    }
    const fuResult = await recordFollowUpAttempt({
      lead,
      user: req.user,
      employeeId: ownerEmployeeId,
      body: { ...req.body.followUp, quotationRequired: true },
      idempotencyKey: `fu_${idempotencyKey}`,
    });
    followUp = fuResult.followUp;
  }

  // 3. Create or update Quotation (with recovery context if step 3 fails after step 2).
  let quote = null;
  try {
    if (existingDraft) {
      quote = await Quotation.findOneAndUpdate(
        { _id: existingDraft._id, version: existingDraft.version, status: existingDraft.status },
        {
          $set: {
            ...contentFields,
            followUpId: existingDraft.followUpId || followUp._id,
            lineItems,
            totals,
            validFrom: new Date(qInput.validFrom),
            validUntil: new Date(qInput.validUntil),
            currency: "INR",
            ...(employee ? {} : { internalNotes: qInput.internalNotes }),
          },
          $push: {
            history: userHistory(req, "draft_updated", existingDraft.version, {
              fromStatus: existingDraft.status,
              toStatus: existingDraft.status,
              note: `Updated with follow-up attempt #${followUp.attemptNumber}`,
            }),
          },
        },
        { new: true, runValidators: true }
      );
      if (!quote) throw ApiError.conflict("Quotation draft changed while updating; reload and retry");
    } else {
      const quoteKey = `qt_${idempotencyKey}`;
      quote = await Quotation.findOne({ createdBy: req.user._id, creationIdempotencyKey: quoteKey }).select("+creationIdempotencyKey");
      if (!quote) {
        const draftDoc = new Quotation({
          leadId: lead._id,
          leadCode: lead.code,
          followUpId: followUp._id,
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
          preparedByName: req.user.name ?? employee?.name ?? "User",
          creationIdempotencyKey: quoteKey,
          status: "DRAFT",
          approvalStatus: "NOT_SUBMITTED",
          ...contentFields,
          lineItems,
          totals,
          validFrom: new Date(qInput.validFrom),
          validUntil: new Date(qInput.validUntil),
          currency: "INR",
          internalNotes: employee ? "" : qInput.internalNotes,
          history: [userHistory(req, "draft_created", 1, {
            toStatus: "DRAFT",
            idempotencyKey: quoteKey,
            note: `Created inline during follow-up attempt #${followUp.attemptNumber}`,
          })],
        });
        try {
          await draftDoc.save();
          quote = draftDoc;
        } catch (err) {
          if (err?.code === 11000) {
            quote = await Quotation.findOne({ createdBy: req.user._id, creationIdempotencyKey: quoteKey }).select("+creationIdempotencyKey");
          } else {
            throw err;
          }
        }
      }
    }

    if (!followUp.quotationId || String(followUp.quotationId) !== String(quote._id)) {
      followUp = await LeadFollowUp.findByIdAndUpdate(
        followUp._id,
        { $set: { quotationId: quote._id, quotationNumber: quote.quotationNumber } },
        { new: true }
      );
    }

    if (qInput.submitForApproval && ["DRAFT", "REVISION_REQUESTED"].includes(quote.status)) {
      const submitKey = `sub_${idempotencyKey}`;
      const alreadySubmitted = quote.history.some((entry) => entry.idempotencyKey === submitKey);
      if (!alreadySubmitted) {
        const submitted = await Quotation.findOneAndUpdate(
          { _id: quote._id, version: quote.version, status: quote.status },
          {
            $set: { status: "PENDING_APPROVAL", approvalStatus: "PENDING" },
            $unset: {
              revisionReason: 1,
              revisionRequestedAt: 1,
              revisionRequestedBy: 1,
              changeRequestDetails: 1,
            },
            $push: {
              history: userHistory(req, "submitted_for_approval", quote.version, {
                fromStatus: quote.status,
                toStatus: "PENDING_APPROVAL",
                idempotencyKey: submitKey,
              }),
            },
          },
          { new: true, runValidators: true }
        );
        if (submitted) {
          quote = submitted;
          await Lead.updateOne(
            { _id: lead._id },
            {
              $push: {
                activity: {
                  label: `Quotation ${quote.quotationNumber} submitted for approval`,
                  description: quote.title || `v${quote.version} · INR ${(quote.totals.grandTotalPaise / 100).toFixed(2)}`,
                  actor: req.user.name ?? "Team Member",
                  timestamp: new Date(),
                  icon: "file-text",
                },
              },
            }
          );
          await notifyOnce(`quotation:${quote._id}:v${quote.version}:submitted`, {
            title: "Quotation submitted for approval",
            description: `${quote.quotationNumber} (${quote.title || lead.code || client.name}) awaits Master Admin review.`,
            category: "Work",
            href: `/master-admin/quotations/${quote._id}`,
          });
        }
      }
    }
  } catch (err) {
    if (err instanceof ApiError) {
      err.details = { ...(typeof err.details === "object" && err.details ? err.details : {}), partialFollowUpId: String(followUp._id) };
      throw err;
    }
    throw new ApiError(500, err?.message || "Follow-up was saved, but quotation save failed", {
      partialFollowUpId: String(followUp._id),
    });
  }

  return sendCreated(res, {
    followUp: serializeFollowUp(followUp, !employee),
    quotation: serializedQuote(quote, Boolean(employee)),
  });
});
