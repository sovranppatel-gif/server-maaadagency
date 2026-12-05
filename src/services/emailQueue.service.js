import path from "path";
import { EmailJob } from "../models/EmailJob.js";
import { FinalBill } from "../models/FinalBill.js";
import { PaymentPromise } from "../models/PaymentPromise.js";
import { Quotation } from "../models/Quotation.js";
import { Work } from "../models/Work.js";
import { PaymentRecord } from "../models/PaymentRecord.js";
import { Client } from "../models/Client.js";
import {
  getCommunicationConfig,
  isRecipientSuppressed,
  sendTransactionalEmail,
} from "./emailProvider.service.js";
import {
  formatCurrencyINR,
  getTemplateByKey,
  renderTemplateContent,
} from "./emailTemplate.service.js";
import { generateFinalBillPdf } from "./finalBillPdf.service.js";
import { generateQuotationPdf } from "./quotationPdf.js";
import { notifyEmployeeOnce, notifyOnce } from "./notification.service.js";
import { loadGeneralSettings } from "./settings.service.js";
import { resolveBillingLogoPath } from "./billingSettings.service.js";

const RETRY_DELAY_MINUTES = [5, 30, 120];

function nextRetryDate(attemptCount) {
  const idx = Math.min(Math.max(attemptCount - 1, 0), RETRY_DELAY_MINUTES.length - 1);
  return new Date(Date.now() + RETRY_DELAY_MINUTES[idx] * 60 * 1000);
}

async function resolveAttachmentBuffer(job) {
  const logoPath = path.resolve(process.cwd(), "..", "frontend", "public", "images", "logo.png");

  if (job.attachmentType === "FINAL_BILL_PDF" && job.billId) {
    const bill = await FinalBill.findById(job.billId);
    if (!bill) throw new Error("Linked final bill not found for PDF attachment");
    if (!["APPROVED", "ISSUED", "SENT"].includes(bill.status)) {
      throw new Error("Final bill PDF attachment is only allowed for approved/issued bills");
    }
    const snapshot =
      Array.isArray(bill.versions) && bill.versions.length > 0
        ? bill.versions[bill.versions.length - 1]
        : null;
    const billingLogoPath = await resolveBillingLogoPath(bill.agencyDetails);
    const buffer = await generateFinalBillPdf({ bill, snapshot, logoPath: billingLogoPath });
    const safeCode = String(bill.invoiceNumber || bill.code || "FinalBill").replace(/[^A-Z0-9-]/gi, "");
    return [
      {
        filename: `${safeCode}.pdf`,
        content: buffer,
        contentType: "application/pdf",
      },
    ];
  }

  if (job.attachmentType !== "QUOTATION_PDF" || !job.quotationId) {
    return [];
  }
  const quote = await Quotation.findById(job.quotationId);
  if (!quote) throw new Error("Linked quotation not found for PDF attachment");
  const versionNum = job.attachmentVersion || quote.version;
  const snapshot =
    versionNum === quote.version
      ? quote.versions?.find((v) => v.version === quote.version) || quote
      : quote.versions?.find((v) => v.version === versionNum);
  const approvalStatus = snapshot?.approvalStatus || quote.approvalStatus;
  if (approvalStatus !== "APPROVED") {
    throw new Error("Quotation PDF attachment is only allowed for APPROVED quotations");
  }
  const general = await loadGeneralSettings();
  const buffer = await generateQuotationPdf({
    quote,
    snapshot: snapshot || quote,
    general,
    logoPath,
  });
  const safeNumber = String(quote.quotationNumber || "Quotation").replace(/[^A-Z0-9-]/gi, "");
  return [
    {
      filename: `${safeNumber}-v${snapshot?.version || quote.version}.pdf`,
      content: buffer,
      contentType: "application/pdf",
    },
  ];
}

export async function processEmailJob(jobId) {
  const now = new Date();
  const job = await EmailJob.findOneAndUpdate(
    {
      _id: jobId,
      status: { $in: ["QUEUED", "FAILED"] },
      approvalRequired: false,
      nextAttemptAt: { $lte: now },
    },
    { $set: { status: "PROCESSING" } },
    { new: true }
  );

  if (!job) {
    return null;
  }

  try {
    const suppression = await isRecipientSuppressed(job.recipientEmail);
    if (suppression.suppressed) {
      job.status = "SUPPRESSED";
      job.suppressionReason = suppression.reason;
      job.processedAt = new Date();
      job.auditHistory.push({
        event: "SUPPRESSED",
        actor: "System",
        note: suppression.reason,
      });
      await job.save();
      return job;
    }

    const attachments = await resolveAttachmentBuffer(job);
    const result = await sendTransactionalEmail({
      to: job.recipientEmail,
      subject: job.subject,
      html: job.htmlBody,
      text: job.textBody,
      attachments,
    });

    if (result.ok) {
      job.status = "SENT";
      job.provider = result.provider || "smtp";
      job.providerMessageId = result.providerMessageId || "";
      job.deliveryEvent = result.deliveryEvent || "SMTP_ACCEPTED";
      job.deliveryEventAt = new Date();
      job.attemptCount += 1;
      job.lastError = "";
      job.processedAt = new Date();
      job.auditHistory.push({
        event: result.deliveryEvent || "SMTP_ACCEPTED",
        actor: "System",
        note:
          result.deliveryNote ||
          `${result.provider || "smtp"} accepted (${result.providerMessageId || "ok"})`,
      });
      await job.save();
      return job;
    }

    // Provider unconfigured or failed — NEVER fake "SENT".
    job.attemptCount += 1;
    job.lastError = result.error || "Email delivery failed";
    job.provider = result.provider || "";
    if (result.code === "EMAIL_NOT_CONFIGURED" || job.attemptCount >= job.maxAttempts) {
      job.status = "FAILED";
    } else {
      job.status = "QUEUED";
      job.nextAttemptAt = nextRetryDate(job.attemptCount);
    }
    job.processedAt = new Date();
    job.auditHistory.push({
      event: "FAILED",
      actor: "System",
      note: job.lastError,
    });
    await job.save();
    return job;
  } catch (err) {
    job.attemptCount += 1;
    job.lastError = err?.message || "Unexpected email queue error";
    job.status = job.attemptCount >= job.maxAttempts ? "FAILED" : "QUEUED";
    if (job.status === "QUEUED") {
      job.nextAttemptAt = nextRetryDate(job.attemptCount);
    }
    job.processedAt = new Date();
    job.auditHistory.push({
      event: "ERROR",
      actor: "System",
      note: job.lastError,
    });
    await job.save();
    return job;
  }
}

export async function enqueueEmailJob({
  templateKey,
  recipientEmail,
  recipientName = "",
  variables = {},
  subjectOverride = "",
  messageOverride = "",
  category,
  relatedModel = "None",
  relatedId,
  relatedCode = "",
  leadId,
  clientId,
  quotationId,
  workId,
  paymentId,
  billId,
  attachmentType = "NONE",
  attachmentVersion,
  scheduledAt,
  approvalRequired = false,
  idempotencyKey,
  createdBy,
  createdByName = "System",
  isAutomated = false,
  processImmediately = true,
}) {
  if (idempotencyKey) {
    const existing = await EmailJob.findOne({ idempotencyKey });
    if (existing) {
      return { job: existing, deduplicated: true };
    }
  }

  const config = await getCommunicationConfig();
  if (isAutomated && config.emailAutomationEnabled === false) {
    return { job: null, skipped: true, reason: "Email automation is paused" };
  }

  const normalizedEmail = String(recipientEmail || "").trim().toLowerCase();
  if (!normalizedEmail) {
    return { job: null, skipped: true, reason: "Recipient email is missing" };
  }

  const tpl = await getTemplateByKey(templateKey);
  if (!tpl) {
    throw new Error(`Email template ${templateKey} not found`);
  }
  if (!tpl.active && isAutomated) {
    return { job: null, skipped: true, reason: `Template ${templateKey} is disabled` };
  }

  const mergedVars = {
    recipientName: recipientName || "Valued Client",
    ...variables,
    ...(messageOverride ? { customMessage: messageOverride } : {}),
  };

  const rendered = renderTemplateContent(tpl, mergedVars);
  const suppression = await isRecipientSuppressed(normalizedEmail);
  const effectiveSchedule = scheduledAt ? new Date(scheduledAt) : new Date();

  const job = await EmailJob.create({
    templateKey,
    templateVersion: tpl.version || 1,
    category: category || tpl.category || "MANUAL",
    recipientEmail: normalizedEmail,
    recipientName,
    relatedModel,
    relatedId,
    relatedCode,
    leadId,
    clientId,
    quotationId,
    workId,
    paymentId,
    billId,
    variables: mergedVars,
    subject: subjectOverride?.trim() || rendered.subject,
    htmlBody: rendered.htmlBody,
    textBody: rendered.textBody,
    attachmentType,
    attachmentVersion,
    scheduledAt: effectiveSchedule,
    nextAttemptAt: effectiveSchedule,
    status: suppression.suppressed ? "SUPPRESSED" : "QUEUED",
    suppressionReason: suppression.suppressed ? suppression.reason : "",
    approvalRequired: Boolean(approvalRequired),
    idempotencyKey: idempotencyKey || undefined,
    createdBy,
    createdByName,
    auditHistory: [
      {
        event: suppression.suppressed ? "SUPPRESSED" : "QUEUED",
        actor: createdByName,
        note: suppression.suppressed ? suppression.reason : `Template ${templateKey} v${tpl.version || 1}`,
      },
    ],
  });

  if (
    processImmediately &&
    !suppression.suppressed &&
    !approvalRequired &&
    effectiveSchedule <= new Date()
  ) {
    const processed = await processEmailJob(job._id);
    return { job: processed || job, deduplicated: false };
  }

  return { job, deduplicated: false };
}

/**
 * Scans Quotations, Works, and PaymentRecords for scheduled reminders
 * and dispatches due EmailJobs. Invoked by protected cron endpoint or Admin trigger.
 */
export async function runScheduledAutomationScan() {
  const config = await getCommunicationConfig();
  if (!config.emailAutomationEnabled) {
    return { skipped: true, reason: "Email automation is disabled", queued: 0 };
  }

  const now = new Date();
  const in48Hours = new Date(now.getTime() + 48 * 60 * 60 * 1000);
  const in72Hours = new Date(now.getTime() + 72 * 60 * 60 * 1000);
  const dayKey = now.toISOString().slice(0, 10);
  let queued = 0;

  // 1. Sent quotations expiring within 48 hours with no customer decision yet.
  const expiringQuotes = await Quotation.find({
    status: "SENT",
    validUntil: { $gte: now, $lte: in48Hours },
  })
    .limit(50)
    .lean();

  for (const quote of expiringQuotes) {
    const client = quote.clientId ? await Client.findById(quote.clientId).lean() : null;
    const recipient = client?.email;
    if (!recipient) continue;
    const res = await enqueueEmailJob({
      templateKey: "QUOTATION_REMINDER",
      recipientEmail: recipient,
      recipientName: quote.clientName || client?.name || "",
      variables: {
        clientName: quote.clientName || client?.name || "Client",
        quotationNumber: quote.quotationNumber,
        service: quote.service || "",
        grandTotal: formatCurrencyINR(quote.totals?.grandTotalPaise || 0),
        validUntil: quote.validUntil ? new Date(quote.validUntil).toLocaleDateString("en-IN") : "Soon",
        customMessage: "Please let us know if you would like to confirm or adjust this quotation before expiry.",
        salesOwnerName: quote.createdByName || "MAAAD Agency Team",
      },
      relatedModel: "Quotation",
      relatedId: quote._id,
      relatedCode: quote.quotationNumber,
      leadId: quote.leadId,
      clientId: quote.clientId,
      quotationId: quote._id,
      approvalRequired: Boolean(config.approvalRequiredForScheduled),
      idempotencyKey: `auto:quote-expiring:${quote._id}:${dayKey}`,
      isAutomated: true,
      processImmediately: false,
    });
    if (res.job && !res.deduplicated) queued += 1;
  }

  // 2. Payment milestones due in <= 72h or overdue.
  const payments = await PaymentRecord.find({
    status: { $in: ["UNPAID", "PARTIALLY_PAID", "OVERDUE"] },
    dueDate: { $lte: in72Hours },
  })
    .limit(100)
    .lean();

  for (const pmt of payments) {
    const client = pmt.clientId ? await Client.findById(pmt.clientId).lean() : null;
    const recipient = client?.email;
    if (!recipient) continue;
    const due = pmt.dueDate ? new Date(pmt.dueDate) : null;
    const isOverdue = Boolean(due && due < now);
    const remainingPaise = Math.max(0, (pmt.amountDuePaise || 0) - (pmt.amountReceivedPaise || 0));
    if (remainingPaise <= 0) continue;

    if (isOverdue && pmt.status !== "OVERDUE") {
      await PaymentRecord.updateOne({ _id: pmt._id }, { $set: { status: "OVERDUE" } });
    }

    const templateKey = isOverdue ? "OVERDUE_PAYMENT" : "PAYMENT_DUE_REMINDER";
    const res = await enqueueEmailJob({
      templateKey,
      recipientEmail: recipient,
      recipientName: pmt.clientName || client?.name || "",
      variables: {
        clientName: pmt.clientName || client?.name || "Client",
        paymentCode: pmt.code || String(pmt._id),
        paymentMilestone: pmt.paymentMilestone,
        amountDue: formatCurrencyINR(pmt.amountDuePaise),
        balanceRemaining: formatCurrencyINR(remainingPaise),
        dueDate: due ? due.toLocaleDateString("en-IN") : "Upon receipt",
        notes: pmt.notes || "",
      },
      relatedModel: "PaymentRecord",
      relatedId: pmt._id,
      relatedCode: pmt.code || "",
      workId: pmt.workId,
      quotationId: pmt.quotationId,
      leadId: pmt.leadId,
      clientId: pmt.clientId,
      paymentId: pmt._id,
      approvalRequired: Boolean(config.approvalRequiredForScheduled),
      idempotencyKey: `auto:pmt:${templateKey}:${pmt._id}:${dayKey}`,
      isAutomated: true,
      processImmediately: false,
    });
    if (res.job && !res.deduplicated) queued += 1;
  }

  // 3. Payment Promises due in <= 24h or overdue (internal notifications without sensitive figures)
  const in24Hours = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const openPromises = await PaymentPromise.find({
    status: { $in: ["OPEN", "PARTIALLY_FULFILLED", "OVERDUE"] },
    promisedDate: { $lte: in24Hours },
  })
    .limit(100)
    .lean();

  for (const prom of openPromises) {
    const promisedDt = new Date(prom.promisedDate);
    const missed = promisedDt < now;
    if (missed && prom.status === "OPEN") {
      await PaymentPromise.updateOne({ _id: prom._id }, { $set: { status: "OVERDUE" } });
    }
    const kind = missed ? "missed" : "upcoming";
    await notifyOnce(`promise:${kind}:${prom._id}:${dayKey}`, {
      title: missed ? "Missed payment promise date" : "Upcoming payment promise date",
      description: `${prom.code} for ${prom.workCode || prom.clientName} (${prom.clientName})`,
      category: "Work",
      href: `/master-admin/work/${prom.workId}`,
    });
    if (prom.executionEmployeeId) {
      await notifyEmployeeOnce(prom.executionEmployeeId, `promise-emp:${kind}:${prom._id}:${dayKey}`, {
        title: missed ? "Follow up on missed payment promise" : "Payment promise reminder due",
        description: `${prom.code} for ${prom.workCode || prom.clientName}`,
        href: `/employee/tasks/${prom.workCode || prom.workId}`,
      });
    }
  }

  return { skipped: false, queued };
}

export async function runDueEmailJobs({ limit = 25, includeScheduledScan = false } = {}) {
  const scanResult = includeScheduledScan
    ? await runScheduledAutomationScan()
    : { skipped: false, queued: 0 };

  const dueJobs = await EmailJob.find({
    status: { $in: ["QUEUED", "FAILED"] },
    approvalRequired: false,
    nextAttemptAt: { $lte: new Date() },
  })
    .sort({ scheduledAt: 1, createdAt: 1 })
    .limit(limit)
    .select("_id")
    .lean();

  const results = [];
  for (const row of dueJobs) {
    const processed = await processEmailJob(row._id);
    if (processed) {
      results.push({
        id: String(processed._id),
        status: processed.status,
        lastError: processed.lastError || "",
      });
    }
  }

  return {
    scanned: scanResult,
    processedCount: results.length,
    results,
  };
}
