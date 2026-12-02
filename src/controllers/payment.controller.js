import { Client } from "../models/Client.js";
import { Employee } from "../models/Employee.js";
import { Lead } from "../models/Lead.js";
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
  return {
    $or: [{ salesEmployeeId: employeeId }, { executionEmployeeId: employeeId }],
  };
}

/** GET /api/payments */
export const listPayments = asyncHandler(async (req, res) => {
  const query = q(req);
  const { page, limit, skip } = getPagination(query, { defaultLimit: 25 });
  const filter = {};

  if (query.status && query.status !== "All") filter.status = query.status;
  if (query.workId) filter.workId = query.workId;
  if (query.quotationId) filter.quotationId = query.quotationId;
  if (query.clientId) filter.clientId = query.clientId;
  if (query.search) {
    filter.$or = [
      { code: { $regex: query.search, $options: "i" } },
      { clientName: { $regex: query.search, $options: "i" } },
      { paymentMilestone: { $regex: query.search, $options: "i" } },
      { workCode: { $regex: query.search, $options: "i" } },
      { quotationNumber: { $regex: query.search, $options: "i" } },
      { referenceId: { $regex: query.search, $options: "i" } },
    ];
  }

  if (req.user.role === "EMPLOYEE") {
    const emp = await resolveEmployee(req);
    if (!emp) throw ApiError.forbidden("Employee profile required");
    Object.assign(filter, buildEmployeePaymentFilter(emp._id));
  }

  const [items, total] = await Promise.all([
    PaymentRecord.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    PaymentRecord.countDocuments(filter),
  ]);

  return sendSuccess(
    res,
    items.map((doc) => ({ ...doc, id: String(doc._id), _id: undefined })),
    { meta: buildMeta({ page, limit, total }) }
  );
});

/** GET /api/payments/summary */
export const paymentSummary = asyncHandler(async (req, res) => {
  const match = {};
  if (req.user.role === "EMPLOYEE") {
    const emp = await resolveEmployee(req);
    if (!emp) throw ApiError.forbidden("Employee profile required");
    Object.assign(match, buildEmployeePaymentFilter(emp._id));
  }

  const rows = await PaymentRecord.aggregate([
    { $match: { ...match, status: { $ne: "CANCELLED" } } },
    {
      $group: {
        _id: "$status",
        count: { $sum: 1 },
        duePaise: { $sum: "$amountDuePaise" },
        receivedPaise: { $sum: "$amountReceivedPaise" },
      },
    },
  ]);

  let totalDuePaise = 0;
  let totalReceivedPaise = 0;
  let overdueCount = 0;
  let unpaidCount = 0;
  let paidCount = 0;

  for (const row of rows) {
    totalDuePaise += row.duePaise || 0;
    totalReceivedPaise += row.receivedPaise || 0;
    if (row._id === "OVERDUE") overdueCount = row.count;
    if (row._id === "UNPAID" || row._id === "PARTIALLY_PAID") unpaidCount += row.count;
    if (row._id === "PAID") paidCount = row.count;
  }

  return sendSuccess(res, {
    totalDuePaise,
    totalReceivedPaise,
    outstandingPaise: Math.max(0, totalDuePaise - totalReceivedPaise),
    overdueCount,
    unpaidCount,
    paidCount,
  });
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

  const work = workId ? await Work.findOne(byIdOrCode(workId, "code")) : null;
  const quote = quotationId
    ? await Quotation.findOne(byIdOrCode(quotationId, "quotationNumber"))
    : work?.quotationId
      ? await Quotation.findById(work.quotationId)
      : null;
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
  const client = await Client.findById(resolvedClientId).lean();
  if (!client) throw ApiError.notFound("Client not found");

  const approvedTotalPaise =
    work?.acceptedAmountPaise ||
    quote?.totals?.grandTotalPaise ||
    amountDuePaise;

  const record = await PaymentRecord.create({
    workId: work?._id,
    workCode: work?.code || "",
    quotationId: quote?._id,
    quotationNumber: quote?.quotationNumber || "",
    leadId: lead?._id,
    clientId: client._id,
    clientName: work?.clientName || quote?.clientName || client.name,
    salesEmployeeId: work?.salesEmployeeId || quote?.employeeId || lead?.assignedEmployeeId,
    executionEmployeeId: work?.employeeId,
    approvedTotalPaise,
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

/** PATCH /api/payments/:id — Master Admin updates & records verified payments. */
export const updatePaymentRecord = asyncHandler(async (req, res) => {
  const record = await PaymentRecord.findOne(byIdOrCode(req.params.id));
  if (!record) throw ApiError.notFound("Payment record not found");

  const previousStatus = record.status;
  const previousReceived = record.amountReceivedPaise || 0;

  if (req.body.amountReceivedPaise !== undefined) {
    record.amountReceivedPaise = req.body.amountReceivedPaise;
  }
  if (req.body.paymentDate !== undefined) {
    record.paymentDate = req.body.paymentDate ? new Date(req.body.paymentDate) : undefined;
  }
  if (req.body.paymentMethod !== undefined) {
    record.paymentMethod = req.body.paymentMethod;
  }
  if (req.body.referenceId !== undefined) {
    record.referenceId = req.body.referenceId;
  }
  if (req.body.dueDate !== undefined) {
    record.dueDate = req.body.dueDate ? new Date(req.body.dueDate) : undefined;
  }
  if (req.body.notes !== undefined) {
    record.notes = req.body.notes;
  }

  if (req.body.verifyPayment) {
    record.verifiedBy = req.user._id;
    record.verifiedByName = req.user.name || "Master Admin";
    record.verifiedAt = new Date();
  }

  // Recompute status unless explicitly cancelled/overridden
  if (req.body.status === "CANCELLED") {
    record.status = "CANCELLED";
  } else if (record.amountReceivedPaise >= record.amountDuePaise) {
    record.status = "PAID";
    if (!record.paymentDate) record.paymentDate = new Date();
  } else if (record.amountReceivedPaise > 0) {
    record.status = "PARTIALLY_PAID";
  } else if (record.dueDate && new Date(record.dueDate) < new Date()) {
    record.status = "OVERDUE";
  } else if (req.body.status) {
    record.status = req.body.status;
  }

  const deltaReceived = (record.amountReceivedPaise || 0) - previousReceived;
  record.auditHistory.push({
    action: req.body.verifyPayment ? "PAYMENT_VERIFIED" : "UPDATED",
    actorId: req.user._id,
    actorName: req.user.name || "Master Admin",
    amountPaise: deltaReceived > 0 ? deltaReceived : record.amountReceivedPaise,
    note: `Status: ${previousStatus} -> ${record.status}${record.referenceId ? ` · Ref: ${record.referenceId}` : ""}`,
  });

  await record.save();

  const client = await Client.findById(record.clientId).lean();
  const general = await loadGeneralSettings();
  const remainingPaise = Math.max(0, record.amountDuePaise - record.amountReceivedPaise);

  if (deltaReceived > 0 || (previousStatus !== "PAID" && record.status === "PAID")) {
    const title = record.status === "PAID" ? "Payment received in full" : "Partial payment received";
    const desc = `${record.clientName} paid ${formatCurrencyINR(record.amountReceivedPaise)} for ${record.paymentMilestone} (${record.code})`;
    await notify({
      title,
      description: desc,
      category: "Work",
      href: "/master-admin/payments",
    });

    if (record.salesEmployeeId) {
      await notifyEmployee(record.salesEmployeeId, {
        title,
        description: desc,
        href: `/employee/tasks`,
      });
    }
    if (record.executionEmployeeId && String(record.executionEmployeeId) !== String(record.salesEmployeeId || "")) {
      await notifyEmployee(record.executionEmployeeId, {
        title,
        description: desc,
        href: record.workId ? `/employee/tasks/${record.workId}` : "/employee/tasks",
      });
    }

    if (req.body.sendReceiptEmail !== false && client?.email) {
      const tplKey = record.status === "PAID" ? "FINAL_PAYMENT_CONFIRMATION" : "PAYMENT_RECEIVED";
      await enqueueEmailJob({
        templateKey: tplKey,
        recipientEmail: client.email,
        recipientName: record.clientName,
        variables: {
          clientName: record.clientName,
          paymentCode: record.code,
          paymentMilestone: record.paymentMilestone,
          relatedCode: record.workCode || record.quotationNumber || record.code,
          amountReceived: formatCurrencyINR(deltaReceived > 0 ? deltaReceived : record.amountReceivedPaise),
          paymentMethod: record.paymentMethod,
          referenceId: record.referenceId || "Recorded",
          paymentDate: record.paymentDate
            ? new Date(record.paymentDate).toLocaleDateString("en-IN")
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
        createdBy: req.user._id,
        createdByName: req.user.name || "Master Admin",
        processImmediately: true,
      }).catch(() => {});
    }
  }

  return sendSuccess(res, record.toJSON());
});

/** POST /api/payments/:id/request-reminder */
export const requestPaymentReminder = asyncHandler(async (req, res) => {
  const record = await PaymentRecord.findOne(byIdOrCode(req.params.id));
  if (!record) throw ApiError.notFound("Payment record not found");
  if (record.status === "PAID" || record.status === "CANCELLED") {
    throw ApiError.conflict(`Cannot send payment reminder for ${record.status} payment`);
  }

  let isEmployee = false;
  if (req.user.role === "EMPLOYEE") {
    isEmployee = true;
    const emp = await resolveEmployee(req);
    if (!emp) throw ApiError.forbidden("Employee profile required");
    const allowed =
      String(record.salesEmployeeId || "") === String(emp._id) ||
      String(record.executionEmployeeId || "") === String(emp._id);
    if (!allowed) throw ApiError.forbidden("You are not authorized for this payment record");
  }

  const client = await Client.findById(record.clientId).lean();
  if (!client?.email) {
    throw ApiError.badRequest("Client email address is missing");
  }

  const general = await loadGeneralSettings();
  const isOverdue = Boolean(record.dueDate && new Date(record.dueDate) < new Date());
  const remainingPaise = Math.max(0, record.amountDuePaise - record.amountReceivedPaise);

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
