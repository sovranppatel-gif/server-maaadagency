import crypto from "crypto";
import { env } from "../config/env.js";
import { getFirebaseStatus } from "../config/firebase.js";
import { Client } from "../models/Client.js";
import { EmailJob } from "../models/EmailJob.js";
import { EmailTemplate } from "../models/EmailTemplate.js";
import { Employee } from "../models/Employee.js";
import { Lead } from "../models/Lead.js";
import { Quotation } from "../models/Quotation.js";
import { Work } from "../models/Work.js";
import { User } from "../models/User.js";
import { q } from "../middleware/validate.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { ApiError } from "../utils/ApiError.js";
import { sendCreated, sendSuccess } from "../utils/apiResponse.js";
import { buildMeta, getPagination } from "../utils/query.js";
import { byIdOrCode } from "../utils/query.js";
import {
  addEmailSuppression,
  getCommunicationConfig,
  getEmailProviderStatus,
  listEmailSuppressions,
  removeEmailSuppression,
  updateCommunicationConfig,
  verifyEmailWebhookSignature,
} from "../services/emailProvider.service.js";
import {
  DEFAULT_EMAIL_TEMPLATES,
  ensureDefaultTemplates,
  formatCurrencyINR,
  renderTemplateContent,
} from "../services/emailTemplate.service.js";
import {
  enqueueEmailJob,
  processEmailJob,
  runDueEmailJobs,
} from "../services/emailQueue.service.js";
import { notify, notifyOnce } from "../services/notification.service.js";
import { loadGeneralSettings } from "../services/settings.service.js";

function verifySecretString(provided, expected) {
  if (!provided || !expected || expected.startsWith("YOUR_")) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function resolveEmployeeForRequest(req) {
  if (req.user?.role !== "EMPLOYEE") return null;
  const empId = req.user.employee?._id || req.user.employee;
  if (empId) {
    const emp = await Employee.findById(empId);
    if (emp) return emp;
  }
  return Employee.findOne({ loginAccountId: req.user._id });
}

/** GET /api/communications/status — Safe operational status for Admin & Employee portals. */
export const getCommunicationStatus = asyncHandler(async (_req, res) => {
  const [fb, emailStatus, config] = await Promise.all([
    Promise.resolve(getFirebaseStatus()),
    getEmailProviderStatus(),
    getCommunicationConfig(),
  ]);

  return sendSuccess(res, {
    firebaseConfigured: fb.configured,
    firebaseProjectId: fb.projectId,
    fcmNotificationsEnabled: Boolean(config.fcmNotificationsEnabled && env.fcmNotificationsEnabled),
    emailConfigured: emailStatus.configured,
    emailProvider: emailStatus.activeProvider,
    emailReason: emailStatus.configured ? "" : emailStatus.reason,
    emailAutomationEnabled: config.emailAutomationEnabled,
  });
});

/** GET /api/communications/settings — Master Admin only. */
export const getAdminCommunicationSettings = asyncHandler(async (_req, res) => {
  const [fb, emailStatus, config, suppressions] = await Promise.all([
    Promise.resolve(getFirebaseStatus()),
    getEmailProviderStatus(),
    getCommunicationConfig(),
    listEmailSuppressions(),
  ]);

  return sendSuccess(res, {
    firebase: fb,
    email: emailStatus,
    config,
    suppressionCount: suppressions.length,
    cronConfigured: Boolean(env.cronSecret && !env.cronSecret.startsWith("YOUR_")),
  });
});

/** PATCH /api/communications/settings — Master Admin only. */
export const updateAdminCommunicationSettings = asyncHandler(async (req, res) => {
  const config = await updateCommunicationConfig(req.body);
  return sendSuccess(res, { config });
});

/** POST /api/communications/test-email — Master Admin only. */
export const sendTestEmail = asyncHandler(async (req, res) => {
  const { recipientEmail, templateKey } = req.body;
  const status = await getEmailProviderStatus();
  if (!status.configured) {
    throw ApiError.badRequest(status.reason || "SMTP Not Configured");
  }

  const resJob = await enqueueEmailJob({
    templateKey,
    recipientEmail,
    recipientName: "CRM Test Recipient",
    variables: {
      recipientName: "CRM Test Recipient",
      clientName: "Test Client Pvt. Ltd.",
      otpCode: "482910",
      expiryMinutes: "10",
      quotationNumber: "QT-TEST-001",
      version: "1",
      service: "Brand Identity & Signage",
      grandTotal: "₹45,000.00",
      validUntil: "31 Dec 2026",
      customMessage: "This is a live test email from MAAAD Agency CRM Communication Settings.",
      salesOwnerName: req.user.name || "Master Admin",
      salesOwnerPhone: "+91 98765 43210",
      workCode: "WK-TEST-01",
      workTitle: "Office Branding Rollout",
      assigneeName: "Design Execution Team",
      deadline: "15 Dec 2026",
      progress: "65",
      status: "IN_PROGRESS",
      progressNote: "Print proofs approved and production started.",
      paymentCode: "PMT-0001",
      paymentMilestone: "50% Advance",
      relatedCode: "WK-TEST-01",
      amountDue: "₹22,500.00",
      amountReceived: "₹22,500.00",
      balanceRemaining: "₹22,500.00",
      dueDate: "10 Dec 2026",
      paymentMethod: "UPI",
      referenceId: "UTR-TEST-9988",
      paymentDate: "02 Dec 2026",
      notes: "Sample payment notice",
    },
    category: "MANUAL",
    relatedModel: "None",
    createdBy: req.user._id,
    createdByName: req.user.name || "Master Admin",
    processImmediately: true,
  });

  if (!resJob.job || resJob.job.status !== "SENT") {
    throw ApiError.badRequest(resJob.job?.lastError || "Email test delivery failed");
  }

  return sendSuccess(res, resJob.job.toJSON());
});

/** GET /api/communications/templates */
export const listEmailTemplates = asyncHandler(async (_req, res) => {
  await ensureDefaultTemplates();
  const templates = await EmailTemplate.find().sort({ category: 1, key: 1 }).lean();
  return sendSuccess(
    res,
    templates.map((t) => ({ ...t, id: String(t._id), _id: undefined }))
  );
});

/** PATCH /api/communications/templates/:key */
export const updateEmailTemplate = asyncHandler(async (req, res) => {
  await ensureDefaultTemplates();
  const tpl = await EmailTemplate.findOne({ key: req.params.key });
  if (!tpl) throw ApiError.notFound("Email template not found");

  if (req.body.name !== undefined) tpl.name = req.body.name;
  if (req.body.subject !== undefined) tpl.subject = req.body.subject;
  if (req.body.htmlBody !== undefined) tpl.htmlBody = req.body.htmlBody;
  if (req.body.textBody !== undefined) tpl.textBody = req.body.textBody;
  if (req.body.active !== undefined) tpl.active = req.body.active;
  tpl.version = (tpl.version || 1) + 1;
  tpl.updatedBy = req.user._id;
  tpl.updatedByName = req.user.name || "Master Admin";
  await tpl.save();

  return sendSuccess(res, tpl.toJSON());
});

/** POST /api/communications/templates/:key/reset — Restore default template content. */
export const resetEmailTemplate = asyncHandler(async (req, res) => {
  const def = DEFAULT_EMAIL_TEMPLATES.find((item) => item.key === req.params.key);
  if (!def) throw ApiError.notFound("Default template not found");
  const tpl = await EmailTemplate.findOneAndUpdate(
    { key: def.key },
    {
      $set: {
        name: def.name,
        category: def.category,
        subject: def.subject,
        htmlBody: def.htmlBody,
        textBody: def.textBody,
        allowedVariables: def.allowedVariables,
        active: true,
        updatedBy: req.user._id,
        updatedByName: req.user.name || "Master Admin",
      },
      $inc: { version: 1 },
    },
    { upsert: true, new: true }
  );
  return sendSuccess(res, tpl.toJSON());
});

/** POST /api/communications/templates/:key/preview */
export const previewEmailTemplate = asyncHandler(async (req, res) => {
  await ensureDefaultTemplates();
  const tpl = await EmailTemplate.findOne({ key: req.params.key });
  if (!tpl) throw ApiError.notFound("Email template not found");

  const sampleVars = {
    recipientName: "Aarav Mehta",
    clientName: "Grow Skills Tech Pvt. Ltd.",
    otpCode: "739204",
    expiryMinutes: "10",
    quotationNumber: "QT-1042",
    version: "2",
    service: "Flex & Offset Printing",
    grandTotal: "₹84,960.00",
    validUntil: "20 Dec 2026",
    customMessage: "Please find your updated quotation attached for review.",
    salesOwnerName: "Riya Sharma",
    salesOwnerPhone: "+91 98200 11223",
    workCode: "WK-1019",
    workTitle: "Exhibition Booth Branding",
    assigneeName: "Reena Sahu",
    deadline: "18 Dec 2026",
    progress: "70",
    status: "IN_PROGRESS",
    progressNote: "Vinyl lamination complete; frame assembly in progress.",
    paymentCode: "PMT-0014",
    paymentMilestone: "50% Advance Payment",
    relatedCode: "WK-1019",
    amountDue: "₹42,480.00",
    amountReceived: "₹42,480.00",
    balanceRemaining: "₹42,480.00",
    dueDate: "12 Dec 2026",
    paymentMethod: "BANK_TRANSFER",
    referenceId: "NEFT-8839201",
    paymentDate: "02 Dec 2026",
    notes: "Please mention PMT-0014 in transfer remarks.",
    ...(req.body?.variables || {}),
  };

  const rendered = renderTemplateContent(tpl, sampleVars);
  return sendSuccess(res, {
    key: tpl.key,
    version: tpl.version,
    ...rendered,
    allowedVariables: tpl.allowedVariables,
  });
});

/** GET /api/communications/emails — Master Admin sees all; Employee sees authorized Lead/Work records. */
export const listEmailJobs = asyncHandler(async (req, res) => {
  const query = q(req);
  const { page, limit, skip } = getPagination(query, { defaultLimit: 25 });
  const filter = {};

  if (query.status && query.status !== "All") filter.status = query.status;
  if (query.category && query.category !== "All") filter.category = query.category;
  if (query.templateKey) filter.templateKey = query.templateKey;
  if (query.leadId) filter.leadId = query.leadId;
  if (query.quotationId) filter.quotationId = query.quotationId;
  if (query.workId) filter.workId = query.workId;
  if (query.paymentId) filter.paymentId = query.paymentId;

  if (query.search) {
    filter.$or = [
      { recipientEmail: { $regex: query.search, $options: "i" } },
      { recipientName: { $regex: query.search, $options: "i" } },
      { subject: { $regex: query.search, $options: "i" } },
      { relatedCode: { $regex: query.search, $options: "i" } },
    ];
  }

  const employee = await resolveEmployeeForRequest(req);
  if (req.user?.role === "EMPLOYEE") {
    if (!employee) throw ApiError.forbidden("Employee profile not found");
    const [leadIds, workIds] = await Promise.all([
      Lead.find({
        $or: [{ assignedEmployeeId: employee._id }, { createdByEmployeeId: employee._id }],
      }).distinct("_id"),
      Work.find({
        $or: [{ employeeId: employee._id }, { salesEmployeeId: employee._id }],
      }).distinct("_id"),
    ]);

    filter.$and = [
      ...(filter.$and || []),
      {
        $or: [
          { createdBy: req.user._id },
          ...(leadIds.length > 0 ? [{ leadId: { $in: leadIds } }] : []),
          ...(workIds.length > 0 ? [{ workId: { $in: workIds } }] : []),
        ],
      },
    ];
    // Never leak security OTP payloads or emails in employee logs
    filter.category = { $ne: "SECURITY" };
  }

  const [items, total, counts] = await Promise.all([
    EmailJob.find(filter)
      .select("-htmlBody")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    EmailJob.countDocuments(filter),
    EmailJob.aggregate([
      { $match: req.user?.role === "EMPLOYEE" ? filter : {} },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]),
  ]);

  const summary = Object.fromEntries(counts.map((c) => [c._id, c.count]));
  return sendSuccess(
    res,
    items.map((item) => ({ ...item, id: String(item._id), _id: undefined })),
    { meta: { ...buildMeta({ page, limit, total }), summary } }
  );
});

/** POST /api/communications/emails/:id/approve — Approve & dispatch queued email (Master Admin). */
export const approveEmailJob = asyncHandler(async (req, res) => {
  const job = await EmailJob.findById(req.params.id);
  if (!job) throw ApiError.notFound("Email job not found");
  if (!["QUEUED", "FAILED"].includes(job.status)) {
    throw ApiError.conflict(`Cannot approve email job in ${job.status} status`);
  }

  job.approvalRequired = false;
  job.approvedBy = req.user._id;
  job.approvedByName = req.user.name || "Master Admin";
  job.approvedAt = new Date();
  job.nextAttemptAt = new Date();
  job.auditHistory.push({
    event: "APPROVED",
    actor: req.user.name || "Master Admin",
    note: "Approved for immediate dispatch",
  });
  await job.save();

  const updated = await processEmailJob(job._id);
  return sendSuccess(res, (updated || job).toJSON());
});

/** POST /api/communications/emails/:id/cancel — Cancel queued email (Master Admin). */
export const cancelEmailJob = asyncHandler(async (req, res) => {
  const job = await EmailJob.findById(req.params.id);
  if (!job) throw ApiError.notFound("Email job not found");
  if (job.status === "SENT") {
    throw ApiError.conflict("Sent emails cannot be cancelled");
  }

  job.status = "CANCELLED";
  job.auditHistory.push({
    event: "CANCELLED",
    actor: req.user.name || "Master Admin",
    note: "Cancelled by Master Admin",
  });
  await job.save();
  return sendSuccess(res, job.toJSON());
});

/** POST /api/communications/emails/:id/retry — Retry failed email (Master Admin). */
export const retryEmailJob = asyncHandler(async (req, res) => {
  const job = await EmailJob.findById(req.params.id);
  if (!job) throw ApiError.notFound("Email job not found");
  if (!["FAILED", "QUEUED"].includes(job.status)) {
    throw ApiError.conflict(`Cannot retry email job in ${job.status} status`);
  }

  job.status = "QUEUED";
  job.approvalRequired = false;
  job.nextAttemptAt = new Date();
  job.lastError = "";
  job.auditHistory.push({
    event: "RETRY_REQUESTED",
    actor: req.user.name || "Master Admin",
  });
  await job.save();

  const updated = await processEmailJob(job._id);
  return sendSuccess(res, (updated || job).toJSON());
});

/** GET /api/communications/suppressions */
export const getEmailSuppressions = asyncHandler(async (_req, res) => {
  const list = await listEmailSuppressions();
  return sendSuccess(res, list);
});

/** POST /api/communications/suppressions */
export const createEmailSuppression = asyncHandler(async (req, res) => {
  const list = await addEmailSuppression({
    email: req.body.email,
    reason: req.body.reason || "OPT_OUT",
    source: req.user.name || "Master Admin",
  });
  return sendCreated(res, list);
});

/** DELETE /api/communications/suppressions/:email */
export const deleteEmailSuppression = asyncHandler(async (req, res) => {
  const list = await removeEmailSuppression(decodeURIComponent(req.params.email));
  return sendSuccess(res, list);
});

/**
 * POST /api/communications/quotations/:id/send-email
 * Sends an APPROVED quotation to the customer with optional PDF attachment.
 * Only transitions Quotation -> SENT if email provider succeeds!
 */
export const sendQuotationViaEmail = asyncHandler(async (req, res) => {
  const quote = await Quotation.findOne(byIdOrCode(req.params.id, "quotationNumber"));
  if (!quote) throw ApiError.notFound("Quotation not found");

  const employee = await resolveEmployeeForRequest(req);
  if (req.user.role === "EMPLOYEE") {
    if (!employee) throw ApiError.forbidden("Employee profile required");
    const lead = quote.leadId ? await Lead.findById(quote.leadId).select("assignedEmployeeId createdByEmployeeId").lean() : null;
    const isOwner =
      String(quote.employeeId || "") === String(employee._id) ||
      String(lead?.assignedEmployeeId || "") === String(employee._id) ||
      String(lead?.createdByEmployeeId || "") === String(employee._id);
    if (!isOwner) throw ApiError.forbidden("You are not authorized to send this quotation");
  }

  if (quote.status !== "APPROVED" || quote.approvalStatus !== "APPROVED") {
    throw ApiError.conflict(
      `Only APPROVED quotations can be sent by email (current status: ${quote.status})`
    );
  }
  if (quote.validUntil && new Date(quote.validUntil) < new Date()) {
    throw ApiError.conflict("An expired quotation cannot be sent");
  }

  const emailStatus = await getEmailProviderStatus();
  if (!emailStatus.configured) {
    throw ApiError.badRequest(emailStatus.reason || "SMTP Not Configured");
  }

  const client = quote.clientId ? await Client.findById(quote.clientId).lean() : null;
  const lead = quote.leadId ? await Lead.findById(quote.leadId).lean() : null;
  const recipientEmail = (
    req.body.recipientEmail ||
    client?.email ||
    lead?.email ||
    ""
  )
    .trim()
    .toLowerCase();

  if (!recipientEmail) {
    throw ApiError.badRequest("Customer email address is required before sending quotation email");
  }

  const [general, salesEmployee] = await Promise.all([
    loadGeneralSettings(),
    quote.employeeId ? Employee.findById(quote.employeeId).select("name phone email").lean() : null,
  ]);

  const attachPdf = req.body.attachPdf !== false;
  const customMessage =
    req.body.message?.trim() ||
    `Please find attached quotation ${quote.quotationNumber} for ${quote.service}.`;

  const result = await enqueueEmailJob({
    templateKey: "QUOTATION_READY",
    recipientEmail,
    recipientName: quote.clientName || client?.name || "",
    variables: {
      clientName: quote.clientName || client?.name || "Valued Client",
      quotationNumber: quote.quotationNumber,
      version: String(quote.version || 1),
      service: quote.service || "",
      grandTotal: formatCurrencyINR(quote.totals?.grandTotalPaise || 0),
      validUntil: quote.validUntil ? new Date(quote.validUntil).toLocaleDateString("en-IN") : "14 days",
      customMessage,
      salesOwnerName: salesEmployee?.name || req.user.name || "MAAAD Agency Team",
      salesOwnerPhone: salesEmployee?.phone || general?.supportPhone || "",
      agencyName: general?.agencyName || "MAAAD Agency",
    },
    subjectOverride: req.body.subject,
    messageOverride: customMessage,
    category: "QUOTATION",
    relatedModel: "Quotation",
    relatedId: quote._id,
    relatedCode: quote.quotationNumber,
    leadId: quote.leadId,
    clientId: quote.clientId,
    quotationId: quote._id,
    attachmentType: attachPdf ? "QUOTATION_PDF" : "NONE",
    attachmentVersion: quote.version || 1,
    createdBy: req.user._id,
    createdByName: req.user.name || employee?.name || "Team Member",
    processImmediately: true,
  });

  if (!result.job || result.job.status !== "SENT") {
    throw ApiError.badRequest(
      result.job?.lastError || result.job?.suppressionReason || "Quotation email could not be sent"
    );
  }

  // Verified SENT -> transition Quotation status cleanly (matching manual mark-sent semantics)
  const now = new Date();
  quote.status = "SENT";
  quote.customerDecisionStatus = "SENT";
  quote.customerDecisionVerificationStatus = "NONE";
  quote.sentAt = now;
  quote.sentBy = req.user._id;
  quote.sentByName = req.user.name || employee?.name || "User";
  quote.sentMethod = "EMAIL";
  quote.sentReference = result.job.providerMessageId || recipientEmail;
  quote.sentNote = `Email sent to ${recipientEmail}`;
  quote.sentVersion = quote.version;

  if (Array.isArray(quote.versions)) {
    const snap = quote.versions.find((v) => v.version === quote.version);
    if (snap) {
      snap.status = "SENT";
    }
  }

  quote.history.push({
    action: "sent_to_customer",
    fromStatus: "APPROVED",
    toStatus: "SENT",
    version: quote.version,
    actorId: req.user._id,
    actorName: req.user.name || employee?.name || "Team Member",
    actorRole: req.user.role,
    note: `Email dispatched to ${recipientEmail}`,
    timestamp: now,
  });

  await quote.save();

  if (quote.leadId) {
    await Lead.updateOne(
      { _id: quote.leadId },
      {
        $push: {
          activity: {
            label: `Quotation ${quote.quotationNumber} emailed to customer`,
            description: `v${quote.version} sent to ${recipientEmail}${attachPdf ? " with PDF attached" : ""}`,
            actor: req.user.name || "Team Member",
            timestamp: now,
            icon: "send",
          },
        },
      }
    );
  }

  if (employee) {
    await notifyOnce(`quotation:${quote._id}:v${quote.version}:email-sent`, {
      title: "Quotation emailed to customer",
      description: `${employee.name} emailed ${quote.quotationNumber} v${quote.version} to ${recipientEmail}`,
      category: "Work",
      href: `/master-admin/quotations/${quote._id}`,
    });
  }

  return sendSuccess(res, {
    quotationId: String(quote._id),
    status: quote.status,
    emailJob: result.job.toJSON(),
  });
});

/**
 * POST /api/communications/works/:id/notify-customer
 * Admin sends immediately; assigned/sales Employee queues for Admin approval or dispatches if auto-approved.
 */
export const notifyWorkCustomer = asyncHandler(async (req, res) => {
  const work = await Work.findOne(byIdOrCode(req.params.id, "code"));
  if (!work) throw ApiError.notFound("Work order not found");

  const employee = await resolveEmployeeForRequest(req);
  if (req.user.role === "EMPLOYEE") {
    if (!employee) throw ApiError.forbidden("Employee profile required");
    const isOwner =
      String(work.employeeId || "") === String(employee._id) ||
      String(work.salesEmployeeId || "") === String(employee._id);
    if (!isOwner) throw ApiError.forbidden("You are not authorized for this work order");
  }

  const [client, assignee, general] = await Promise.all([
    work.clientId ? Client.findById(work.clientId).lean() : null,
    work.employeeId ? Employee.findById(work.employeeId).select("name").lean() : null,
    loadGeneralSettings(),
  ]);

  const recipientEmail = (req.body.recipientEmail || client?.email || "").trim().toLowerCase();
  if (!recipientEmail) {
    throw ApiError.badRequest("Client email address is missing on this Work Order");
  }

  const isEmployeeRequest = req.user.role === "EMPLOYEE";
  const customMessage = req.body.message?.trim() || work.progressNote || "Here is your latest project update.";

  const resJob = await enqueueEmailJob({
    templateKey: req.body.templateKey,
    recipientEmail,
    recipientName: work.clientName || client?.name || "",
    variables: {
      clientName: work.clientName || client?.name || "Valued Client",
      workCode: work.code || "",
      workTitle: work.title || "",
      service: work.service || "",
      assigneeName: assignee?.name || "MAAAD Execution Team",
      deadline: work.deadline ? new Date(work.deadline).toLocaleDateString("en-IN") : "TBD",
      status: work.status || "",
      progress: String(work.progress ?? 0),
      progressNote: customMessage,
      customMessage,
      agencyName: general?.agencyName || "MAAAD Agency",
    },
    category: "WORK",
    relatedModel: "Work",
    relatedId: work._id,
    relatedCode: work.code || "",
    leadId: work.leadId,
    quotationId: work.quotationId,
    workId: work._id,
    clientId: work.clientId,
    approvalRequired: isEmployeeRequest,
    createdBy: req.user._id,
    createdByName: req.user.name || employee?.name || "Team Member",
    processImmediately: !isEmployeeRequest,
  });

  if (isEmployeeRequest && resJob.job) {
    await notify({
      title: "Customer update email queued for review",
      description: `${employee?.name || req.user.name} requested ${req.body.templateKey} email for ${work.code}`,
      category: "Work",
      href: "/master-admin/communications",
    });
  }

  return sendCreated(res, {
    approvalRequired: isEmployeeRequest,
    emailJob: resJob.job ? resJob.job.toJSON() : null,
  });
});

/** POST /api/communications/cron/run — Serverless-safe scheduled scanner + queue processor. */
export const runCommunicationsCron = asyncHandler(async (req, res) => {
  const cronHeader = req.get("X-Cron-Secret") || "";
  const authHeader = req.get("Authorization") || "";
  const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";

  const secretOk =
    verifySecretString(cronHeader, env.cronSecret) ||
    verifySecretString(bearerToken, env.cronSecret);

  if (!secretOk) {
    // Allow authenticated Master Admin manual trigger too via protect-style inline check if JWT provided
    throw ApiError.unauthorized("Invalid or missing cron secret");
  }

  const result = await runDueEmailJobs({ limit: 30, includeScheduledScan: true });
  return sendSuccess(res, result);
});

/** POST /api/communications/cron/trigger — Master Admin UI manual trigger. */
export const triggerCommunicationsCronAdmin = asyncHandler(async (_req, res) => {
  const result = await runDueEmailJobs({ limit: 30, includeScheduledScan: true });
  return sendSuccess(res, result);
});

/** POST /api/communications/webhooks/email — Delivery/bounce webhook verified via HMAC secret. */
export const handleEmailWebhook = asyncHandler(async (req, res) => {
  const sig = req.get("X-Webhook-Signature") || req.get("svix-signature") || "";
  const rawPayload = typeof req.rawBody === "string" ? req.rawBody : JSON.stringify(req.body || {});
  if (!verifyEmailWebhookSignature(sig, rawPayload)) {
    throw ApiError.unauthorized("Invalid webhook signature");
  }

  const eventType = String(req.body?.type || req.body?.event || "").toLowerCase();
  const providerMessageId = req.body?.data?.email_id || req.body?.providerMessageId || "";
  const emailAddress = req.body?.data?.to?.[0] || req.body?.email || "";

  if (providerMessageId) {
    await EmailJob.updateMany(
      { providerMessageId },
      {
        $set: {
          deliveryEvent: eventType,
          deliveryEventAt: new Date(),
        },
        $push: {
          auditHistory: {
            event: `WEBHOOK_${eventType.toUpperCase()}`,
            actor: "Webhook",
            note: emailAddress || "",
            at: new Date(),
          },
        },
      }
    );
  }

  if (emailAddress && (eventType.includes("bounce") || eventType.includes("complain") || eventType.includes("unsub"))) {
    await addEmailSuppression({
      email: emailAddress,
      reason: eventType.toUpperCase(),
      source: "webhook",
    });
  }

  return sendSuccess(res, { received: true });
});
