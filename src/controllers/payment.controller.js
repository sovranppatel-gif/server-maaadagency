import fs from "node:fs/promises";
import path from "node:path";
import { Client } from "../models/Client.js";
import { Employee } from "../models/Employee.js";
import { FileAsset } from "../models/FileAsset.js";
import { Lead } from "../models/Lead.js";
import { PaymentPromise } from "../models/PaymentPromise.js";
import { PaymentRecord } from "../models/PaymentRecord.js";
import { Quotation } from "../models/Quotation.js";
import { Work } from "../models/Work.js";
import { env } from "../config/env.js";
import { q } from "../middleware/validate.js";
import { enqueueEmailJob } from "../services/emailQueue.service.js";
import { formatCurrencyINR } from "../services/emailTemplate.service.js";
import { verifyEmailWebhookSignature } from "../services/emailProvider.service.js";
import { notify, notifyEmployee } from "../services/notification.service.js";
import { loadGeneralSettings } from "../services/settings.service.js";
import {
  calculatePaymentRecordAmounts,
  summarizePaymentRecords,
  syncPaymentRecordAmounts,
} from "../services/financialCalculation.service.js";
import {
  getWorkFinancialContext,
  quoteMilestoneFilter,
  reserveQuotationScheduleDelta,
  reserveWorkScheduleDelta,
} from "../services/paymentSchedule.service.js";
import { getPaymentDashboard } from "../services/paymentDashboard.service.js";
import { syncFinalBillPaymentSnapshot } from "../services/finalBillPaymentSnapshot.service.js";
import { UPLOAD_ROOT } from "../middleware/upload.js";
import { ApiError } from "../utils/ApiError.js";
import { sendCreated, sendSuccess } from "../utils/apiResponse.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { buildMeta, byIdOrCode, getPagination } from "../utils/query.js";

async function resolveEmployee(req) {
  if (req.user?.role !== "EMPLOYEE") return null;
  const empId = req.user.employee?._id || req.user.employee;
  if (empId) {
    const emp = await Employee.findById(empId);
    if (emp) return emp;
  }
  return Employee.findOne({ loginAccountId: req.user._id });
}

function buildEmployeePaymentFilter(employeeId) {
  return { salesEmployeeId: employeeId };
}

function isSalesEmployee(employee) {
  return employee?.department === "Sales";
}

function recomputeMilestoneVerificationState(record) {
  return syncPaymentRecordAmounts(record);
}

async function resolveAuthorizedWork(req, workIdOrCode) {
  const work = await Work.findOne(byIdOrCode(workIdOrCode));
  if (!work) throw ApiError.notFound("Work order not found");
  if (req.user.role === "MASTER_ADMIN" || req.user.role === "ADMIN") {
    return { work, accessLevel: "ADMIN", employee: null };
  }
  const emp = await resolveEmployee(req);
  if (!emp) throw ApiError.forbidden("Employee profile required");
  const isExecution = String(work.employeeId || "") === String(emp._id);
  const isSales = String(work.salesEmployeeId || "") === String(emp._id);
  if (isExecution) return { work, accessLevel: "EXECUTION", employee: emp };
  if (isSales && isSalesEmployee(emp)) return { work, accessLevel: "SALES_READONLY", employee: emp };
  throw ApiError.forbidden("You are not assigned to this work order");
}

/** GET /api/payments */
export const listPayments = asyncHandler(async (req, res) => {
  const query = q(req);
  const { page, limit, skip } = getPagination(query, { defaultLimit: 25 });
  const clauses = [];
  const fixedFilter = {};
  if (query.workId) fixedFilter.workId = query.workId;
  if (query.quotationId) fixedFilter.quotationId = query.quotationId;
  if (query.clientId) fixedFilter.clientId = query.clientId;
  if (Object.keys(fixedFilter).length) clauses.push(fixedFilter);
  if (query.search) {
    clauses.push({ $or: [
      { code: { $regex: query.search, $options: "i" } },
      { clientName: { $regex: query.search, $options: "i" } },
      { paymentMilestone: { $regex: query.search, $options: "i" } },
      { workCode: { $regex: query.search, $options: "i" } },
      { quotationNumber: { $regex: query.search, $options: "i" } },
      { referenceId: { $regex: query.search, $options: "i" } },
    ] });
  }

  if (req.user.role === "EMPLOYEE") {
    const emp = await resolveEmployee(req);
    if (!emp) throw ApiError.forbidden("Employee profile required");
    if (!isSalesEmployee(emp)) {
      return sendSuccess(res, [], { meta: buildMeta({ page, limit, total: 0 }) });
    }
    clauses.push(buildEmployeePaymentFilter(emp._id));
  }

  const now = new Date();
  const status = query.status && query.status !== "All" ? query.status : null;
  if (status === "CANCELLED") {
    clauses.push({ status: "CANCELLED" });
  } else if (status) {
    const remaining = { $lt: ["$amountReceivedPaise", "$amountDuePaise"] };
    const dueInFuture = {
      $or: [
        { dueDate: { $exists: false } },
        { dueDate: null },
        { dueDate: { $gte: now } },
      ],
    };
    const amountPaid = { $gte: ["$amountReceivedPaise", "$amountDuePaise"] };
    if (status === "OVERDUE") {
      clauses.push({ status: { $ne: "CANCELLED" }, dueDate: { $lt: now }, $expr: { $and: [remaining, { $gt: ["$amountDuePaise", 0] }] } });
    } else if (status === "UNPAID") {
      clauses.push({ status: { $ne: "CANCELLED" }, ...dueInFuture, $expr: { $eq: ["$amountReceivedPaise", 0] } });
    } else if (status === "PARTIALLY_PAID") {
      clauses.push({ status: { $ne: "CANCELLED" }, $expr: { $and: [{ $gt: ["$amountReceivedPaise", 0] }, remaining] } });
    } else if (status === "PAID") {
      clauses.push({ status: { $ne: "CANCELLED" }, $expr: { $and: [amountPaid, { $gt: ["$amountDuePaise", 0] }] } });
    }
  }

  const filter = clauses.length ? { $and: clauses } : {};
  const [items, total] = await Promise.all([
    PaymentRecord.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    PaymentRecord.countDocuments(filter),
  ]);

  return sendSuccess(
    res,
    items.map((doc) => {
      const amounts = calculatePaymentRecordAmounts(doc, now);
      return {
        ...doc,
        ...amounts,
        amountDuePaise: amounts.duePaise,
        amountReceivedPaise: amounts.verifiedReceivedPaise,
        status: amounts.status,
        id: String(doc._id),
        _id: undefined,
      };
    }),
    { meta: buildMeta({ page, limit, total }) }
  );
});

/** Checks financial relationship authorization before Multer writes a payment proof. */
export const authorizePaymentProofUpload = asyncHandler(async (req, _res, next) => {
  const work = await Work.findOne(byIdOrCode(req.params.workId, "code"));
  if (!work) throw ApiError.notFound("Work order not found");
  const isAdmin = req.user.role === "MASTER_ADMIN";
  if (!isAdmin) {
    const employee = await resolveEmployee(req);
    if (
      req.user.role !== "EMPLOYEE" ||
      !isSalesEmployee(employee) ||
      String(work.salesEmployeeId || "") !== String(employee?._id)
    ) {
      throw ApiError.notFound("Work order not found");
    }
  }
  req.paymentProofWork = work;
  return next();
});

/** POST /api/payments/work/:workId/proofs — private proof upload for an authorized work relationship. */
export const uploadPaymentProof = asyncHandler(async (req, res) => {
  const work = req.paymentProofWork;
  if (!work) throw ApiError.notFound("Work order not found");
  if (!req.file) throw ApiError.badRequest("Select an image or PDF payment proof");

  const extension = path.extname(req.file.originalname).toLowerCase();
  const validTypes = new Map([
    [".png", "image/png"],
    [".jpg", "image/jpeg"],
    [".jpeg", "image/jpeg"],
    [".webp", "image/webp"],
    [".gif", "image/gif"],
    [".pdf", "application/pdf"],
  ]);
  const target = path.resolve(UPLOAD_ROOT, path.basename(req.file.filename));
  const expectedMime = validTypes.get(extension);
  const handle = await fs.open(target, "r");
  const header = Buffer.alloc(16);
  try {
    await handle.read(header, 0, header.length, 0);
  } finally {
    await handle.close();
  }
  const signatures = {
    "image/png": header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    "image/jpeg": header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff,
    "image/webp": header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP",
    "image/gif": ["GIF87a", "GIF89a"].includes(header.toString("ascii", 0, 6)),
    "application/pdf": header.toString("ascii", 0, 5) === "%PDF-",
  };
  if (req.file.mimetype !== expectedMime || !signatures[expectedMime]) {
    await fs.unlink(target);
    throw ApiError.badRequest("Payment proof must be a valid PNG, JPEG, WebP, GIF or PDF file");
  }
  const proof = await FileAsset.create({
    name: path.basename(req.file.originalname),
    storedName: req.file.filename,
    url: "/api/files/pending/download",
    type: extension === ".pdf" ? "pdf" : "image",
    category: "Documents",
    purpose: "PAYMENT_PROOF",
    size: `${req.file.size} bytes`,
    bytes: req.file.size,
    mimeType: expectedMime,
    clientId: work.clientId,
    clientName: work.clientName,
    projectId: work.projectId,
    workId: work._id,
    workCode: work.code,
    isPublic: false,
    uploadedBy: req.user.name || "Team Member",
    uploadedById: req.user._id,
    uploadedAt: new Date(),
  });
  proof.url = `/api/files/${proof._id}/download`;
  await proof.save();
  return sendCreated(res, {
    id: String(proof._id),
    name: proof.name,
    mimeType: proof.mimeType,
    url: proof.url,
  });
});

/** GET /api/payments/pending-transactions — Master Admin verification queue. */
export const listPendingTransactions = asyncHandler(async (req, res) => {
  if (req.user.role !== "MASTER_ADMIN") throw ApiError.forbidden("Payment verification is restricted to Master Admin");
  const query = q(req);
  const { page, limit, skip } = getPagination(query, { defaultLimit: 25 });
  const match = { "transactions.verificationStatus": "PENDING_VERIFICATION", "transactions.entryType": "PAYMENT" };
  const [items, totals] = await Promise.all([
    PaymentRecord.aggregate([
      { $unwind: "$transactions" },
      { $match: { ...match, "transactions.verificationStatus": "PENDING_VERIFICATION", "transactions.entryType": "PAYMENT" } },
      { $sort: { "transactions.createdAt": -1 } },
      { $skip: skip },
      { $limit: limit },
      { $project: {
        paymentId: "$_id",
        paymentCode: "$code",
        workId: 1,
        workCode: 1,
        clientId: 1,
        clientName: 1,
        transaction: "$transactions",
      } },
    ]),
    PaymentRecord.aggregate([
      { $unwind: "$transactions" },
      { $match: match },
      { $count: "total" },
    ]),
  ]);
  const total = totals[0]?.total || 0;
  return sendSuccess(res, items.map((item) => ({
    ...item,
    paymentId: String(item.paymentId),
    workId: String(item.workId || ""),
    clientId: String(item.clientId),
    transaction: { ...item.transaction, id: String(item.transaction._id), _id: undefined },
  })), { meta: buildMeta({ page, limit, total }) });
});

/** GET /api/payments/summary */
export const paymentSummary = asyncHandler(async (req, res) => {
  const filter = { status: { $ne: "CANCELLED" } };
  if (req.user.role === "EMPLOYEE") {
    const emp = await resolveEmployee(req);
    if (!emp) throw ApiError.forbidden("Employee profile required");
    if (!isSalesEmployee(emp)) return sendSuccess(res, summarizePaymentRecords([]));
    Object.assign(filter, buildEmployeePaymentFilter(emp._id));
  }
  const records = await PaymentRecord.find(filter).lean();
  return sendSuccess(res, summarizePaymentRecords(records));
});

/** GET /api/payments/dashboard — Master Admin work-based financial overview. */
export const getPaymentDashboardData = asyncHandler(async (req, res) => {
  if (req.user.role !== "MASTER_ADMIN") {
    throw ApiError.forbidden("Payment dashboard is restricted to Master Admin");
  }
  return sendSuccess(res, await getPaymentDashboard(q(req)));
});

/** POST /api/payments — Master Admin only. */
export const createPaymentRecord = asyncHandler(async (req, res) => {
  const {
    workId,
    quotationId,
    leadId,
    clientId,
    paymentMilestone,
    amountDuePaise,
    dueDate,
    paymentMethod,
    notes,
    sendRequestEmail,
  } = req.body;

  let work = workId ? await Work.findOne(byIdOrCode(workId, "code")) : null;
  if (workId && !work) throw ApiError.notFound("Work order not found");
  const quote = quotationId
    ? await Quotation.findOne(byIdOrCode(quotationId, "quotationNumber"))
    : work?.quotationId
      ? await Quotation.findById(work.quotationId)
      : null;
  if (quotationId && !quote) throw ApiError.notFound("Quotation not found");
  if (!work && quote) {
    work = quote.convertedWorkId
      ? await Work.findById(quote.convertedWorkId)
      : await Work.findOne({ quotationId: quote._id }).sort({ createdAt: -1 });
  }
  if (work?.quotationId && quote && String(work.quotationId) !== String(quote._id)) {
    throw ApiError.badRequest("Quotation does not match the linked work order");
  }
  const lead = leadId
    ? await Lead.findOne(byIdOrCode(leadId))
    : work?.leadId
      ? await Lead.findById(work.leadId)
      : quote?.leadId
        ? await Lead.findById(quote.leadId)
        : null;

  const resolvedClientId = clientId || work?.clientId || quote?.clientId || lead?.clientId;
  if (!resolvedClientId) {
    throw ApiError.badRequest("A linked Work Order, Quotation, Lead, or Client is required");
  }
  if (work?.clientId && String(resolvedClientId) !== String(work.clientId)) {
    throw ApiError.badRequest("Client does not match the linked work order");
  }
  if (quote?.clientId && String(resolvedClientId) !== String(quote.clientId)) {
    throw ApiError.badRequest("Client does not match the linked quotation");
  }
  const client = await Client.findById(resolvedClientId).lean();
  if (!client) throw ApiError.notFound("Client not found");

  const contract = work
    ? await getWorkFinancialContext(work)
    : { contractValuePaise: quote?.totals?.grandTotalPaise || amountDuePaise };
  let scheduleReservation = null;
  if (work) {
    await reserveWorkScheduleDelta(work._id, amountDuePaise);
    scheduleReservation = { kind: "work", id: work._id };
  } else if (quote) {
    await reserveQuotationScheduleDelta(quote._id, amountDuePaise);
    scheduleReservation = { kind: "quotation", id: quote._id };
  }
  let record;
  try {
    record = await PaymentRecord.create({
      workId: work?._id,
      workCode: work?.code || "",
      quotationId: quote?._id,
      quotationVersion: work?.quotationVersion || quote?.version,
      quotationNumber: quote?.quotationNumber || "",
      leadId: lead?._id,
      clientId: client._id,
      clientName: work?.clientName || quote?.clientDetails?.name || client.name,
      salesEmployeeId: work?.salesEmployeeId || quote?.assignedSalesEmployeeId || lead?.assignedEmployeeId,
      executionEmployeeId: work?.employeeId,
      approvedTotalPaise: contract.contractValuePaise || amountDuePaise,
      paymentMilestone,
      amountDuePaise,
      dueDate: dueDate ? new Date(dueDate) : undefined,
      paymentMethod,
      notes: notes || "",
      status: "UNPAID",
      auditHistory: [
        {
          action: "CREATED",
          actorId: req.user._id,
          actorName: req.user.name || "Master Admin",
          amountPaise: amountDuePaise,
          note: paymentMilestone,
        },
      ],
    });
  } catch (error) {
    if (scheduleReservation?.kind === "work") {
      await reserveWorkScheduleDelta(scheduleReservation.id, -amountDuePaise);
    } else if (scheduleReservation?.kind === "quotation") {
      await reserveQuotationScheduleDelta(scheduleReservation.id, -amountDuePaise);
    }
    throw error;
  }

  if (sendRequestEmail && client.email) {
    const general = await loadGeneralSettings();
    await enqueueEmailJob({
      templateKey: "ADVANCE_PAYMENT_REQUEST",
      recipientEmail: client.email,
      recipientName: record.clientName,
      variables: {
        clientName: record.clientName,
        paymentCode: record.code,
        paymentMilestone: record.paymentMilestone,
        relatedCode: record.workCode || record.quotationNumber || record.code,
        amountDue: formatCurrencyINR(record.amountDuePaise),
        dueDate: record.dueDate ? new Date(record.dueDate).toLocaleDateString("en-IN") : "Upon receipt",
        notes: record.notes || "",
        agencyName: general?.agencyName || "MAAAD Agency",
      },
      category: "PAYMENT",
      relatedModel: "PaymentRecord",
      relatedId: record._id,
      relatedCode: record.code,
      workId: record.workId,
      quotationId: record.quotationId,
      leadId: record.leadId,
      clientId: record.clientId,
      paymentId: record._id,
      createdBy: req.user._id,
      createdByName: req.user.name || "Master Admin",
      processImmediately: true,
    }).catch(() => {});
  }

  return sendCreated(res, record.toJSON());
});

/** PATCH /api/payments/:id — Master Admin updates schedule metadata only. */
export const updatePaymentRecord = asyncHandler(async (req, res) => {
  const record = await PaymentRecord.findOne(byIdOrCode(req.params.id));
  if (!record) throw ApiError.notFound("Payment record not found");
  if (record.status === "CANCELLED") throw ApiError.conflict("Cancelled milestones cannot be edited");
  const previousDueDate = record.dueDate;
  if (req.body.dueDate !== undefined) {
    record.dueDate = req.body.dueDate ? new Date(req.body.dueDate) : undefined;
  }
  if (req.body.notes !== undefined) {
    record.notes = req.body.notes;
  }
  recomputeMilestoneVerificationState(record);
  record.auditHistory.push({
    action: "MILESTONE_UPDATED",
    actorId: req.user._id,
    actorName: req.user.name || "Master Admin",
    note: `Due date: ${previousDueDate || "none"} -> ${record.dueDate || "none"}`,
  });
  await record.save();
  return sendSuccess(res, record.toJSON());
});

/** POST /api/payments/:id/request-reminder */
export const requestPaymentReminder = asyncHandler(async (req, res) => {
  const record = await PaymentRecord.findOne(byIdOrCode(req.params.id));
  if (!record) throw ApiError.notFound("Payment record not found");
  const amounts = calculatePaymentRecordAmounts(record);
  if (amounts.status === "PAID" || amounts.status === "CANCELLED") {
    throw ApiError.conflict(`Cannot send payment reminder for ${amounts.status} payment`);
  }

  let isEmployee = false;
  if (req.user.role === "EMPLOYEE") {
    isEmployee = true;
    const emp = await resolveEmployee(req);
    if (!emp) throw ApiError.forbidden("Employee profile required");
    if (!isSalesEmployee(emp)) throw ApiError.forbidden("Payment reminders are limited to Sales employees");
    const allowed = String(record.salesEmployeeId || "") === String(emp._id);
    if (!allowed) throw ApiError.forbidden("You are not authorized for this payment record");
  }

  const client = await Client.findById(record.clientId).lean();
  if (!client?.email) {
    throw ApiError.badRequest("Client email address is missing");
  }

  const general = await loadGeneralSettings();
  const isOverdue = amounts.status === "OVERDUE";
  const remainingPaise = amounts.remainingPaise;

  const jobRes = await enqueueEmailJob({
    templateKey: isOverdue ? "OVERDUE_PAYMENT" : "PAYMENT_DUE_REMINDER",
    recipientEmail: client.email,
    recipientName: record.clientName,
    variables: {
      clientName: record.clientName,
      paymentCode: record.code,
      paymentMilestone: record.paymentMilestone,
      amountDue: formatCurrencyINR(record.amountDuePaise),
      balanceRemaining: formatCurrencyINR(remainingPaise),
      dueDate: record.dueDate ? new Date(record.dueDate).toLocaleDateString("en-IN") : "Upon receipt",
      notes: req.body.message || record.notes || "",
      agencyName: general?.agencyName || "MAAAD Agency",
    },
    category: "PAYMENT",
    relatedModel: "PaymentRecord",
    relatedId: record._id,
    relatedCode: record.code,
    workId: record.workId,
    quotationId: record.quotationId,
    leadId: record.leadId,
    clientId: record.clientId,
    paymentId: record._id,
    approvalRequired: isEmployee,
    createdBy: req.user._id,
    createdByName: req.user.name || "Team Member",
    processImmediately: !isEmployee,
  });

  if (jobRes.job?.status === "SENT") {
    record.lastReminderSentAt = new Date();
  }
  record.auditHistory.push({
    action: isEmployee ? "REMINDER_REQUESTED" : "REMINDER_SENT",
    actorId: req.user._id,
    actorName: req.user.name || "Team Member",
    note: req.body.message || "",
  });
  await record.save();

  if (isEmployee) {
    await notify({
      title: "Payment reminder queued for approval",
      description: `${req.user.name} requested a payment reminder for ${record.clientName} (${record.code})`,
      category: "Work",
      href: "/master-admin/communications",
    });
  }

  return sendSuccess(res, {
    payment: record.toJSON(),
    emailJob: jobRes.job ? jobRes.job.toJSON() : null,
    approvalRequired: isEmployee,
  });
});

/** POST /api/payments/webhook — Verified payment gateway webhook placeholder. */
export const handlePaymentWebhook = asyncHandler(async (req, res) => {
  const sig = req.get("X-Webhook-Signature") || "";
  const rawBody = typeof req.rawBody === "string" ? req.rawBody : JSON.stringify(req.body || {});
  if (!env.emailWebhookSecret || !verifyEmailWebhookSignature(sig, rawBody)) {
    throw ApiError.unauthorized("Invalid payment webhook signature");
  }
  return sendSuccess(res, { received: true });
});

/** GET /api/payments/work/:workId — Full Work payment ledger (milestones, verified receipts, promises). */
export const getWorkPaymentLedger = asyncHandler(async (req, res) => {
  const { work, accessLevel } = await resolveAuthorizedWork(req, req.params.workId);
  if (accessLevel === "EXECUTION") {
    throw ApiError.forbidden("Financial details are not available to execution employees");
  }
  const [milestones, promises, financials] = await Promise.all([
    PaymentRecord.find({
      status: { $ne: "CANCELLED" },
      $or: [{ workId: work._id }, ...(quoteMilestoneFilter(work) ? [quoteMilestoneFilter(work)] : [])],
    }).sort({ dueDate: 1, createdAt: 1 }),
    PaymentPromise.find({ workId: work._id }).sort({ createdAt: -1 }),
    getWorkFinancialContext(work),
  ]);

  const now = new Date();
  return sendSuccess(res, {
    accessLevel,
    summary: {
      totalProjectValuePaise: financials.contractValuePaise,
      contractValueSource: financials.contractValueSource,
      approvedFinalBillValuePaise: financials.approvedFinalBillValuePaise,
      contractBillVariancePaise: financials.contractBillVariancePaise,
      reconciliationRequired: financials.reconciliationRequired,
      totalMilestonesDuePaise: financials.totalMilestonesDuePaise,
      verifiedReceivedPaise: financials.verifiedReceivedPaise,
      pendingVerificationPaise: financials.pendingVerificationPaise,
      pendingAmountPaise: financials.outstandingBalancePaise,
      scheduledOutstandingPaise: financials.scheduledOutstandingPaise,
      unscheduledRemainingPaise: financials.unscheduledRemainingPaise,
      overdueAmountPaise: financials.overdueScheduledPaise,
      nextDuePayment: financials.nextDuePayment,
      paymentCompletionPercent: financials.paymentCompletionPercent,
    },
    milestones: milestones.map((m) => {
      const amounts = calculatePaymentRecordAmounts(m, now);
      return {
        ...m.toJSON(),
        ...amounts,
        amountDuePaise: amounts.duePaise,
        amountReceivedPaise: amounts.verifiedReceivedPaise,
        status: amounts.status,
      };
    }),
    promises: promises.map((p) => {
      const json = p.toJSON();
      if (json.status === "OPEN" && json.promisedDate && new Date(json.promisedDate) < now) {
        json.status = "OVERDUE";
      }
      return json;
    }),
  });
});

/**
 * POST /api/payments/:id/transactions
 * Execution Employee reports customer payment (strictly PENDING_VERIFICATION).
 * Master Admin can optionally verify immediately (verifyNow).
 */
export const recordPaymentTransaction = asyncHandler(async (req, res) => {
  const isAdmin = req.user.role === "MASTER_ADMIN";
  if (!isAdmin && req.user.role !== "EMPLOYEE") {
    throw ApiError.forbidden("Only Master Admin or an authorized sales employee can report payments");
  }
  const emp = isAdmin ? null : await resolveEmployee(req);
  if (!isAdmin && !emp) throw ApiError.forbidden("Employee profile required");
  if (!isAdmin && !isSalesEmployee(emp)) {
    throw ApiError.forbidden("Payment reporting is limited to Sales employees");
  }
  const unscheduledWork = req.params.workId
    ? await Work.findOne(byIdOrCode(req.params.workId, "code"))
    : null;
  if (req.params.workId && !unscheduledWork) throw ApiError.notFound("Work order not found");
  if (
    unscheduledWork &&
    !isAdmin &&
    String(unscheduledWork.salesEmployeeId || "") !== String(emp._id)
  ) {
    throw ApiError.forbidden("Payment reports are limited to your authorized sales client/work relationships");
  }

  let record;
  let transaction;
  let verifyImmediately;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    record = unscheduledWork
      ? await PaymentRecord.findOne({ sourceKey: `unscheduled-work-payments:${unscheduledWork._id}` })
      : await PaymentRecord.findOne(byIdOrCode(req.params.id));
    if (!record && unscheduledWork) {
      const contract = await getWorkFinancialContext(unscheduledWork);
      if (!contract.contractValuePaise) {
        throw ApiError.conflict("An approved contract or final bill is required to record an unscheduled payment");
      }
      record = new PaymentRecord({
        workId: unscheduledWork._id,
        workCode: unscheduledWork.code || "",
        quotationId: unscheduledWork.quotationId,
        quotationVersion: unscheduledWork.quotationVersion,
        quotationNumber: unscheduledWork.quotationNumber || "",
        leadId: unscheduledWork.leadId,
        clientId: unscheduledWork.clientId,
        clientName: unscheduledWork.clientName,
        salesEmployeeId: unscheduledWork.salesEmployeeId,
        executionEmployeeId: unscheduledWork.employeeId,
        approvedTotalPaise: contract.contractValuePaise,
        paymentMilestone: "Unscheduled payment transactions",
        amountDuePaise: 0,
        sourceKey: `unscheduled-work-payments:${unscheduledWork._id}`,
        auditHistory: [{
          action: "UNSCHEDULED_PAYMENT_LEDGER_CREATED",
          actorId: req.user._id,
          actorName: req.user.name || "Master Admin",
          note: "Transactions are allocated directly to the work contract; no installment due date is created.",
        }],
      });
      try {
        await record.save();
      } catch (error) {
        if (error?.code !== 11000) throw error;
        record = await PaymentRecord.findOne({ sourceKey: `unscheduled-work-payments:${unscheduledWork._id}` });
      }
    }
    if (!record && !unscheduledWork) throw ApiError.notFound("Payment milestone not found");
    if (!record) continue;
    if (record.status === "CANCELLED") throw ApiError.conflict("Cancelled milestones cannot receive payments");

    if (!isAdmin) {
      const work = record.workId ? await Work.findById(record.workId).select("salesEmployeeId clientId").lean() : null;
      const authorizedSalesRelationship =
        String(record.salesEmployeeId || "") === String(emp._id) ||
        String(work?.salesEmployeeId || "") === String(emp._id);
      if (!authorizedSalesRelationship) {
        throw ApiError.forbidden("Payment reports are limited to your authorized sales client/work relationships");
      }
      if (work && String(work.clientId) !== String(record.clientId)) {
        throw ApiError.forbidden("Payment record does not match the authorized work client");
      }
    }

    const idempotencyKey = req.body.idempotencyKey;
    verifyImmediately = isAdmin && req.body.verifyNow === true;
    const previous = record.transactions.find((item) => item.idempotencyKey === idempotencyKey);
    if (previous) {
      const requestDate = req.body.paymentDate ? new Date(req.body.paymentDate).getTime() : null;
      if (
        previous.entryType !== "REVERSAL" &&
        previous.amountPaise === req.body.amountPaise &&
        previous.paymentType === req.body.paymentType &&
        previous.paymentMethod === req.body.paymentMethod &&
        previous.referenceId === (req.body.referenceId || "") &&
        previous.proofReference === (req.body.proofReference || (req.body.proofAssetId ? String(req.body.proofAssetId) : "")) &&
        String(previous.proofAssetId || "") === String(req.body.proofAssetId || "") &&
        previous.notes === (req.body.notes || "") &&
        String(previous.linkedPromiseId || "") === String(req.body.linkedPromiseId || "") &&
        (!requestDate || new Date(previous.paymentDate).getTime() === requestDate) &&
        previous.verificationStatus === (verifyImmediately ? "VERIFIED" : "PENDING_VERIFICATION") &&
        String(previous.recordedBy || "") === String(req.user._id)
      ) {
        if (previous.verificationStatus === "VERIFIED" && previous.linkedPromiseId) {
          await applyVerifiedPaymentToPromise(previous.linkedPromiseId, req.user, String(previous._id));
        }
        return sendSuccess(res, record.toJSON());
      }
      throw ApiError.conflict("Idempotency key was already used for a different payment transaction");
    }

    const currentAmounts = calculatePaymentRecordAmounts(record);
    let availablePaise = Math.max(
      0,
      currentAmounts.duePaise - currentAmounts.verifiedReceivedPaise - currentAmounts.pendingVerificationPaise
    );
    if (record.workId) {
      const work = unscheduledWork || await Work.findById(record.workId);
      if (work) {
        const totals = await getWorkFinancialContext(work, { excludePaymentId: record._id });
        const otherAvailable = Math.max(
          0,
          totals.contractValuePaise - totals.verifiedReceivedPaise - totals.pendingVerificationPaise -
            currentAmounts.verifiedReceivedPaise - currentAmounts.pendingVerificationPaise
        );
        availablePaise = record.amountDuePaise > 0
          ? Math.min(availablePaise, otherAvailable)
          : otherAvailable;
      }
    }
    if (req.body.amountPaise > availablePaise) {
      throw ApiError.conflict("Payment amount exceeds the available milestone or contract balance");
    }
    let proofAsset = null;
    if (req.body.proofAssetId) {
      proofAsset = await FileAsset.findOne({
        _id: req.body.proofAssetId,
        purpose: "PAYMENT_PROOF",
        workId: record.workId,
        isPublic: false,
      });
      if (!proofAsset) throw ApiError.badRequest("Payment proof does not belong to this work order");
    }

    if (req.body.linkedPromiseId) {
      const promise = await PaymentPromise.findById(req.body.linkedPromiseId);
      if (!promise || String(promise.workId) !== String(record.workId)) {
        throw ApiError.badRequest("Payment promise does not belong to this work order");
      }
    }

    const now = new Date();
    transaction = {
      entryType: "PAYMENT",
      paymentType: req.body.paymentType,
      amountPaise: req.body.amountPaise,
      paymentDate: req.body.paymentDate ? new Date(req.body.paymentDate) : now,
      paymentMethod: req.body.paymentMethod,
      referenceId: req.body.referenceId || "",
      proofName: proofAsset?.name || req.body.proofName || "",
      proofReference: proofAsset ? String(proofAsset._id) : req.body.proofReference || "",
      proofAssetId: proofAsset?._id,
      notes: req.body.notes || "",
      recordedBy: req.user._id,
      recordedByName: req.user.name || "Team Member",
      recordedByRole: req.user.role,
      verificationStatus: verifyImmediately ? "VERIFIED" : "PENDING_VERIFICATION",
      verifiedBy: verifyImmediately ? req.user._id : undefined,
      verifiedByName: verifyImmediately ? req.user.name || "Master Admin" : "",
      verifiedAt: verifyImmediately ? now : undefined,
      linkedPromiseId: req.body.linkedPromiseId || undefined,
      idempotencyKey,
      createdAt: now,
    };

    record.transactions.push(transaction);
    recomputeMilestoneVerificationState(record);
    record.auditHistory.push({
      action: verifyImmediately ? "TX_RECORDED_VERIFIED" : "TX_SUBMITTED_FOR_VERIFICATION",
      actorId: req.user._id,
      actorName: req.user.name || "Team Member",
      amountPaise: req.body.amountPaise,
      note: `${req.body.paymentMethod} · Ref ${req.body.referenceId ? `***${String(req.body.referenceId).slice(-4)}` : "none"}`,
    });
    try {
      await record.save();
      transaction = record.transactions[record.transactions.length - 1];
      break;
    } catch (error) {
      if (error?.name !== "VersionError" || attempt === 4) throw error;
    }
  }

  if (!record || !transaction) throw ApiError.conflict("Payment could not be recorded; reload and retry");
  if (verifyImmediately && transaction.linkedPromiseId) {
    await applyVerifiedPaymentToPromise(transaction.linkedPromiseId, req.user, String(transaction._id));
  }
  if (verifyImmediately) {
    await syncFinalBillPaymentSnapshot(record.workId);
    await notify({
      title: record.status === "PAID" ? "Payment verified in full" : "Payment verified",
      description: `${record.clientName} milestone payment verified (${record.code})`,
      category: "Work",
      href: record.workId ? `/master-admin/work/${record.workId}` : "/master-admin/payments",
    });
    if (record.executionEmployeeId) {
      await notifyEmployee(record.executionEmployeeId, {
        title: "Payment verified",
        description: `A payment entry on ${record.workCode || record.code} has been verified.`,
        href: record.workId ? `/employee/tasks/${record.workCode || record.workId}` : "/employee/tasks",
      });
    }
    if (req.body.sendReceiptEmail === true) {
      await sendPaymentReceiptEmail(record, transaction, req.user);
    }
  } else {
    await notify({
      title: "Payment verification requested",
      description: `${req.user.name} submitted a payment receipt for ${record.workCode || record.code}`,
      category: "Work",
      href: record.workId ? `/master-admin/work/${record.workId}` : "/master-admin/payments",
    });
  }

  return sendCreated(res, record.toJSON());
});

async function sendPaymentReceiptEmail(record, transaction, actorUser) {
  const client = await Client.findById(record.clientId).lean();
  if (!client?.email) return;
  const general = await loadGeneralSettings();
  const remainingPaise = Math.max(0, record.amountDuePaise - record.amountReceivedPaise);
  await enqueueEmailJob({
    templateKey: record.status === "PAID" ? "FINAL_PAYMENT_CONFIRMATION" : "PAYMENT_RECEIVED",
    recipientEmail: client.email,
    recipientName: record.clientName,
    variables: {
      clientName: record.clientName,
      paymentCode: record.code,
      paymentMilestone: record.paymentMilestone,
      relatedCode: record.workCode || record.quotationNumber || record.code,
      amountReceived: formatCurrencyINR(transaction.amountPaise),
      paymentMethod: transaction.paymentMethod,
      referenceId: transaction.referenceId || "Verified",
      paymentDate: transaction.paymentDate
        ? new Date(transaction.paymentDate).toLocaleDateString("en-IN")
        : new Date().toLocaleDateString("en-IN"),
      balanceRemaining: formatCurrencyINR(remainingPaise),
      agencyName: general?.agencyName || "MAAAD Agency",
    },
    category: "PAYMENT",
    relatedModel: "PaymentRecord",
    relatedId: record._id,
    relatedCode: record.code,
    workId: record.workId,
    quotationId: record.quotationId,
    leadId: record.leadId,
    clientId: record.clientId,
    paymentId: record._id,
    idempotencyKey: `pmt-tx-receipt:${record._id}:${transaction._id}`,
    createdBy: actorUser._id,
    createdByName: actorUser.name || "Master Admin",
    processImmediately: true,
  });
}

async function applyVerifiedPaymentToPromise(promiseId, actorUser, txId) {
  const record = txId
    ? await PaymentRecord.findOne({ "transactions._id": txId })
    : null;
  if (!record) return null;
  const promise = await PaymentPromise.findById(promiseId);
  if (!promise || promise.status === "CANCELLED") return null;
  const linkedPaymentIds = new Set(
    record.transactions
      .filter((entry) =>
        entry.entryType !== "REVERSAL" &&
        entry.verificationStatus === "VERIFIED" &&
        String(entry.linkedPromiseId || "") === String(promiseId)
      )
      .map((entry) => String(entry._id))
  );
  const paidPaise = record.transactions
    .filter((entry) =>
      entry.entryType !== "REVERSAL" &&
      entry.verificationStatus === "VERIFIED" &&
      String(entry.linkedPromiseId || "") === String(promiseId)
    )
    .reduce((total, entry) => total + Number(entry.amountPaise || 0), 0);
  const reversedPaise = record.transactions
    .filter((entry) =>
      entry.entryType === "REVERSAL" &&
      entry.verificationStatus === "VERIFIED" &&
      linkedPaymentIds.has(String(entry.reversalOfTransactionId || ""))
    )
    .reduce((total, entry) => total + Number(entry.amountPaise || 0), 0);
  const fulfilledAmountPaise = Math.max(0, paidPaise - reversedPaise);
  const status = fulfilledAmountPaise >= promise.promisedAmountPaise
    ? "FULFILLED"
    : fulfilledAmountPaise > 0
      ? "PARTIALLY_FULFILLED"
      : "OPEN";
  const changed =
    promise.fulfilledAmountPaise !== fulfilledAmountPaise ||
    promise.status !== status ||
    (txId && String(promise.linkedPaymentTransactionId || "") !== txId);
  if (!changed) return promise;
  promise.fulfilledAmountPaise = fulfilledAmountPaise;
  promise.linkedPaymentTransactionId = txId || promise.linkedPaymentTransactionId;
  promise.status = status;
  promise.reviewedBy = actorUser._id;
  promise.reviewedByName = actorUser.name || "Master Admin";
  promise.reviewedAt = new Date();
  promise.auditHistory.push({
    action: promise.status,
    actorId: actorUser._id,
    actorName: actorUser.name || "Master Admin",
    note: "Verified payment matched to customer promise",
  });
  await promise.save();
  return promise;
}

/** POST /api/payments/:id/transactions/:txId/verify — Master Admin verifies or rejects submitted receipt. */
export const verifyPaymentTransaction = asyncHandler(async (req, res) => {
  const isVerify = req.body.decision === "VERIFY";
  let record;
  let tx;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    record = await PaymentRecord.findOne(byIdOrCode(req.params.id));
    if (!record) throw ApiError.notFound("Payment milestone not found");
    tx = record.transactions.id(req.params.txId);
    if (!tx) throw ApiError.notFound("Payment submission not found");
    if (tx.entryType === "REVERSAL") {
      throw ApiError.conflict("Verified payment reversals cannot be re-reviewed");
    }
    if (req.body.linkedPromiseId) {
      if (tx.linkedPromiseId && String(tx.linkedPromiseId) !== String(req.body.linkedPromiseId)) {
        throw ApiError.conflict("Payment transaction is already linked to a different promise");
      }
      const promise = await PaymentPromise.findById(req.body.linkedPromiseId);
      if (!promise || String(promise.workId) !== String(record.workId)) {
        throw ApiError.badRequest("Payment promise does not belong to this work order");
      }
      tx.linkedPromiseId = promise._id;
    }
    if (tx.verificationStatus !== "PENDING_VERIFICATION") {
      const alreadyApplied =
        (isVerify && tx.verificationStatus === "VERIFIED") ||
        (!isVerify && tx.verificationStatus === "REJECTED");
      if (alreadyApplied) {
        if (isVerify && tx.linkedPromiseId) {
          await applyVerifiedPaymentToPromise(tx.linkedPromiseId, req.user, String(tx._id));
        }
        if (isVerify) await syncFinalBillPaymentSnapshot(record.workId);
        return sendSuccess(res, record.toJSON());
      }
      throw ApiError.conflict("This payment transaction has already been reviewed; submit a new transaction to correct it");
    }

    const now = new Date();
    if (isVerify) {
      tx.verificationStatus = "VERIFIED";
      tx.verifiedBy = req.user._id;
      tx.verifiedByName = req.user.name || "Master Admin";
      tx.verifiedAt = now;
      tx.rejectionReason = "";
    } else {
      tx.verificationStatus = "REJECTED";
      tx.verifiedBy = req.user._id;
      tx.verifiedByName = req.user.name || "Master Admin";
      tx.verifiedAt = now;
      tx.rejectionReason = req.body.rejectionReason || "Verification rejected by Master Admin";
    }

    recomputeMilestoneVerificationState(record);
    record.auditHistory.push({
      action: isVerify ? "TX_VERIFIED" : "TX_REJECTED",
      actorId: req.user._id,
      actorName: req.user.name || "Master Admin",
      amountPaise: tx.amountPaise,
      note: isVerify ? "Verified by Master Admin" : tx.rejectionReason,
    });
    try {
      await record.save();
      tx = record.transactions.id(req.params.txId);
      break;
    } catch (error) {
      if (error?.name !== "VersionError" || attempt === 4) throw error;
    }
  }

  if (isVerify && (req.body.linkedPromiseId || tx.linkedPromiseId)) {
    await applyVerifiedPaymentToPromise(
      req.body.linkedPromiseId || tx.linkedPromiseId,
      req.user,
      String(tx._id)
    );
  }
  if (isVerify) await syncFinalBillPaymentSnapshot(record.workId);

  if (record.executionEmployeeId) {
    await notifyEmployee(record.executionEmployeeId, {
      title: isVerify ? "Payment verified" : "Payment verification rejected",
      description: isVerify
        ? `Payment entry on ${record.workCode || record.code} has been verified.`
        : `Payment submission on ${record.workCode || record.code} was rejected.`,
      href: record.workId ? `/employee/tasks/${record.workCode || record.workId}` : "/employee/tasks",
    });
  }

  if (isVerify && req.body.sendReceiptEmail) {
    await sendPaymentReceiptEmail(record, tx, req.user);
  }

  return sendSuccess(res, record.toJSON());
});

/** POST /api/payments/:id/transactions/:txId/reverse — audited Master Admin correction. */
export const reversePaymentTransaction = asyncHandler(async (req, res) => {
  let record;
  let reversal;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    record = await PaymentRecord.findOne(byIdOrCode(req.params.id));
    if (!record) throw ApiError.notFound("Payment milestone not found");
    const priorReversal = record.transactions.find((entry) => entry.idempotencyKey === req.body.idempotencyKey);
    if (priorReversal) {
      if (
        priorReversal.entryType === "REVERSAL" &&
        priorReversal.amountPaise === req.body.amountPaise &&
        priorReversal.reversalOfTransactionId?.toString() === req.params.txId
      ) {
        if (priorReversal.linkedPromiseId) {
          await applyVerifiedPaymentToPromise(priorReversal.linkedPromiseId, req.user, String(priorReversal._id));
        }
        await syncFinalBillPaymentSnapshot(record.workId);
        return sendSuccess(res, record.toJSON());
      }
      throw ApiError.conflict("Idempotency key was already used for a different payment transaction");
    }

    const original = record.transactions.id(req.params.txId);
    if (!original) throw ApiError.notFound("Payment transaction not found");
    if (original.entryType === "REVERSAL" || original.verificationStatus !== "VERIFIED") {
      throw ApiError.conflict("Only verified payment transactions can be reversed");
    }
    const alreadyReversed = record.transactions
      .filter((entry) =>
        entry.entryType === "REVERSAL" &&
        entry.verificationStatus === "VERIFIED" &&
        entry.reversalOfTransactionId?.toString() === String(original._id)
      )
      .reduce((total, entry) => total + Number(entry.amountPaise || 0), 0);
    if (req.body.amountPaise > original.amountPaise - alreadyReversed) {
      throw ApiError.conflict("Reversal amount exceeds the remaining amount of the original transaction");
    }

    const now = new Date();
    record.transactions.push({
      entryType: "REVERSAL",
      amountPaise: req.body.amountPaise,
      paymentDate: now,
      paymentMethod: original.paymentMethod,
      referenceId: original.referenceId,
      notes: req.body.reason,
      recordedBy: req.user._id,
      recordedByName: req.user.name || "Master Admin",
      recordedByRole: req.user.role,
      verificationStatus: "VERIFIED",
      verifiedBy: req.user._id,
      verifiedByName: req.user.name || "Master Admin",
      verifiedAt: now,
      reversalOfTransactionId: original._id,
      linkedPromiseId: original.linkedPromiseId,
      idempotencyKey: req.body.idempotencyKey,
      createdAt: now,
    });
    reversal = record.transactions[record.transactions.length - 1];
    recomputeMilestoneVerificationState(record);
    record.auditHistory.push({
      action: "TX_REVERSED",
      actorId: req.user._id,
      actorName: req.user.name || "Master Admin",
      amountPaise: req.body.amountPaise,
      note: req.body.reason,
    });
    try {
      await record.save();
      reversal = record.transactions[record.transactions.length - 1];
      break;
    } catch (error) {
      if (error?.name !== "VersionError" || attempt === 4) throw error;
    }
  }

  if (reversal?.linkedPromiseId) {
    await applyVerifiedPaymentToPromise(reversal.linkedPromiseId, req.user, String(reversal._id));
  }
  await syncFinalBillPaymentSnapshot(record.workId);
  return sendSuccess(res, record.toJSON());
});

/** PATCH /api/payments/:id/milestone — Master Admin updates milestone metadata/due date. */
export const updatePaymentMilestone = asyncHandler(async (req, res) => {
  const record = await PaymentRecord.findOne(byIdOrCode(req.params.id));
  if (!record) throw ApiError.notFound("Payment milestone not found");
  if (record.status === "CANCELLED") throw ApiError.conflict("Cancelled milestones cannot be edited");
  if (record.status === "PAID" && req.body.amountDuePaise !== undefined) {
    throw ApiError.conflict("Cannot edit amount due of a fully PAID milestone");
  }
  const amounts = calculatePaymentRecordAmounts(record);
  const cancelling = req.body.status === "CANCELLED";
  if (cancelling && (amounts.verifiedReceivedPaise > 0 || amounts.pendingVerificationPaise > 0)) {
    throw ApiError.conflict("A milestone with recorded or pending payments cannot be cancelled");
  }
  const nextDuePaise = req.body.amountDuePaise ?? record.amountDuePaise;
  if (nextDuePaise < amounts.verifiedReceivedPaise + amounts.pendingVerificationPaise) {
    throw ApiError.conflict("Milestone amount cannot be lower than recorded and pending transactions");
  }
  const scheduleDeltaPaise = nextDuePaise - record.amountDuePaise;
  if (record.workId && scheduleDeltaPaise !== 0) {
    await reserveWorkScheduleDelta(record.workId, scheduleDeltaPaise);
  } else if (record.quotationId && scheduleDeltaPaise !== 0) {
    await reserveQuotationScheduleDelta(record.quotationId, scheduleDeltaPaise);
  }

  if (req.body.paymentMilestone !== undefined) record.paymentMilestone = req.body.paymentMilestone;
  if (req.body.amountDuePaise !== undefined) record.amountDuePaise = nextDuePaise;
  if (req.body.dueDate !== undefined) record.dueDate = req.body.dueDate ? new Date(req.body.dueDate) : undefined;
  if (req.body.notes !== undefined) record.notes = req.body.notes;
  if (cancelling) record.status = "CANCELLED";

  recomputeMilestoneVerificationState(record);
  record.auditHistory.push({
    action: "MILESTONE_EDITED",
    actorId: req.user._id,
    actorName: req.user.name || "Master Admin",
    amountPaise: record.amountDuePaise,
    note: `Milestone updated (${record.paymentMilestone})`,
  });
  try {
    await record.save();
  } catch (error) {
    if (record.workId && scheduleDeltaPaise !== 0) {
      await reserveWorkScheduleDelta(record.workId, -scheduleDeltaPaise);
    } else if (record.quotationId && scheduleDeltaPaise !== 0) {
      await reserveQuotationScheduleDelta(record.quotationId, -scheduleDeltaPaise);
    }
    throw error;
  }
  return sendSuccess(res, record.toJSON());
});

/** GET /api/payments/promises */
export const listPaymentPromises = asyncHandler(async (req, res) => {
  const filter = {};
  if (req.query.workId) {
    const { work, accessLevel } = await resolveAuthorizedWork(req, req.query.workId);
    if (accessLevel === "EXECUTION") {
      throw ApiError.forbidden("Financial promises are not available to execution employees");
    }
    filter.workId = work._id;
  } else if (req.user.role === "EMPLOYEE") {
    const emp = await resolveEmployee(req);
    if (!emp) throw ApiError.forbidden("Employee profile required");
    if (!isSalesEmployee(emp)) return sendSuccess(res, []);
    Object.assign(filter, buildEmployeePaymentFilter(emp._id));
  }

  const items = await PaymentPromise.find(filter).sort({ createdAt: -1 }).limit(100);
  const now = new Date();
  return sendSuccess(
    res,
    items.map((p) => {
      const json = p.toJSON();
      if (json.status === "OPEN" && json.promisedDate && new Date(json.promisedDate) < now) {
        json.status = "OVERDUE";
      }
      return json;
    })
  );
});

/** POST /api/payments/promises — Sales Employee or Master Admin logs a customer payment promise. */
export const createPaymentPromise = asyncHandler(async (req, res) => {
  const { work, accessLevel, employee } = await resolveAuthorizedWork(req, req.body.workId);
  if (accessLevel === "EXECUTION") {
    throw ApiError.forbidden("Payment promises are not available to execution employees");
  }

  const idempotencyKey = req.body.idempotencyKey?.trim() || "";
  if (idempotencyKey) {
    const existing = await PaymentPromise.findOne({ idempotencyKey });
    if (existing) return sendSuccess(res, existing.toJSON());
  }

  const promise = await PaymentPromise.create({
    workId: work._id,
    workCode: work.code || "",
    quotationId: work.quotationId,
    clientId: work.clientId,
    clientName: work.clientName,
    salesEmployeeId: work.salesEmployeeId,
    executionEmployeeId: work.employeeId,
    promisedAmountPaise: req.body.promisedAmountPaise,
    promisedDate: new Date(req.body.promisedDate),
    customerStatement: req.body.customerStatement,
    nextFollowUpDate: req.body.nextFollowUpDate ? new Date(req.body.nextFollowUpDate) : undefined,
    remarks: req.body.remarks || "",
    status: "OPEN",
    recordedBy: req.user._id,
    recordedByName: req.user.name || employee?.name || "Team Member",
    recordedByEmployeeId: employee?._id,
    idempotencyKey: idempotencyKey || undefined,
    auditHistory: [
      {
        action: "PROMISE_RECORDED",
        actorId: req.user._id,
        actorName: req.user.name || "Team Member",
        note: req.body.customerStatement.slice(0, 140),
      },
    ],
  });

  await notify({
    title: "Customer payment promise recorded",
    description: `${req.user.name} logged a payment promise for ${work.code || work.clientName}`,
    category: "Work",
    href: `/master-admin/work/${work._id}`,
  });

  return sendCreated(res, promise.toJSON());
});

/** PATCH /api/payments/promises/:promiseId — Master Admin reviews/corrects promise. */
export const updatePaymentPromise = asyncHandler(async (req, res) => {
  const promise = await PaymentPromise.findOne(byIdOrCode(req.params.promiseId));
  if (!promise) throw ApiError.notFound("Payment promise not found");

  if (req.body.status !== undefined) promise.status = req.body.status;
  if (req.body.promisedAmountPaise !== undefined) promise.promisedAmountPaise = req.body.promisedAmountPaise;
  if (req.body.fulfilledAmountPaise !== undefined) promise.fulfilledAmountPaise = req.body.fulfilledAmountPaise;
  if (req.body.promisedDate !== undefined) promise.promisedDate = new Date(req.body.promisedDate);
  if (req.body.nextFollowUpDate !== undefined) {
    promise.nextFollowUpDate = req.body.nextFollowUpDate ? new Date(req.body.nextFollowUpDate) : undefined;
  }
  if (req.body.customerStatement !== undefined) promise.customerStatement = req.body.customerStatement;
  if (req.body.remarks !== undefined) promise.remarks = req.body.remarks;

  promise.reviewedBy = req.user._id;
  promise.reviewedByName = req.user.name || "Master Admin";
  promise.reviewedAt = new Date();
  promise.auditHistory.push({
    action: `REVIEWED_${promise.status}`,
    actorId: req.user._id,
    actorName: req.user.name || "Master Admin",
    note: req.body.remarks || `Status set to ${promise.status}`,
  });
  await promise.save();

  return sendSuccess(res, promise.toJSON());
});
