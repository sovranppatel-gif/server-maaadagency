import { EmailTemplate } from "../models/EmailTemplate.js";

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function formatCurrencyINR(paise) {
  const num = Number(paise || 0) / 100;
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 2,
  }).format(num);
}

function wrapEmailLayout({ title, badge, bodyHtml, footerNote }) {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:24px;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#171717;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;margin:0 auto;background:#ffffff;border:1px solid #e5e5e5;border-radius:12px;overflow:hidden;">
    <tr>
      <td style="background:#0f0f0f;padding:20px 24px;border-bottom:3px solid #C5161D;">
        <div style="font-size:11px;letter-spacing:0.12em;text-transform:uppercase;color:#fda4af;font-weight:700;">${badge}</div>
        <h1 style="margin:6px 0 0;font-size:20px;line-height:1.3;color:#ffffff;font-weight:700;">${title}</h1>
      </td>
    </tr>
    <tr>
      <td style="padding:24px;font-size:14px;line-height:1.65;color:#262626;">
        ${bodyHtml}
      </td>
    </tr>
    <tr>
      <td style="padding:16px 24px;background:#fafafa;border-top:1px solid #e5e5e5;font-size:12px;color:#737373;">
        ${footerNote || "MAAAD Agency — Automated CRM Communication"}
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export const DEFAULT_EMAIL_TEMPLATES = [
  {
    key: "PASSWORD_RESET_OTP",
    name: "Employee Password Reset OTP",
    category: "SECURITY",
    subject: "Your MAAAD Agency CRM password reset OTP: {{otpCode}}",
    htmlBody: wrapEmailLayout({
      badge: "Security Verification",
      title: "Password Reset Request",
      bodyHtml: `<p>Hello <strong>{{recipientName}}</strong>,</p>
<p>We received a request to reset your MAAAD Agency Employee Portal password.</p>
<div style="margin:20px 0;padding:16px;background:#fef2f2;border:1px solid #fecaca;border-radius:10px;text-align:center;">
  <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.08em;color:#991b1b;">6-Digit Verification OTP</div>
  <div style="margin-top:6px;font-size:32px;font-weight:800;letter-spacing:0.25em;color:#C5161D;">{{otpCode}}</div>
</div>
<p>This code expires in <strong>{{expiryMinutes}} minutes</strong> and can be used once.</p>
<p style="color:#525252;">If you did not request a password reset, you can safely ignore this email. Your password will remain unchanged.</p>`,
    }),
    textBody:
      "Hello {{recipientName}},\n\nYour MAAAD Agency CRM password reset OTP is: {{otpCode}}\n\nThis code expires in {{expiryMinutes}} minutes. If you did not request this, ignore this email.",
    allowedVariables: ["recipientName", "otpCode", "expiryMinutes", "agencyName"],
    active: true,
  },
  {
    key: "QUOTATION_READY",
    name: "Quotation Ready for Client Review",
    category: "QUOTATION",
    subject: "Quotation {{quotationNumber}} (v{{version}}) from {{agencyName}}",
    htmlBody: wrapEmailLayout({
      badge: "Quotation Ready",
      title: "Quotation {{quotationNumber}}",
      bodyHtml: `<p>Dear <strong>{{clientName}}</strong>,</p>
<p>{{customMessage}}</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="8" style="margin:16px 0;background:#fafafa;border:1px solid #e5e5e5;border-radius:8px;font-size:13px;">
  <tr><td style="color:#737373;">Quotation Number</td><td style="font-weight:600;text-align:right;">{{quotationNumber}} (v{{version}})</td></tr>
  <tr><td style="color:#737373;">Service</td><td style="font-weight:600;text-align:right;">{{service}}</td></tr>
  <tr><td style="color:#737373;">Total Amount</td><td style="font-weight:700;text-align:right;color:#C5161D;">{{grandTotal}}</td></tr>
  <tr><td style="color:#737373;">Valid Until</td><td style="font-weight:600;text-align:right;">{{validUntil}}</td></tr>
</table>
<p>Please reply to this email or contact <strong>{{salesOwnerName}}</strong> ({{salesOwnerPhone}}) to approve, request revisions, or schedule next steps.</p>`,
    }),
    textBody:
      "Dear {{clientName}},\n\n{{customMessage}}\n\nQuotation: {{quotationNumber}} (v{{version}})\nService: {{service}}\nTotal Amount: {{grandTotal}}\nValid Until: {{validUntil}}\n\nContact: {{salesOwnerName}} ({{salesOwnerPhone}})",
    allowedVariables: [
      "clientName",
      "quotationNumber",
      "version",
      "service",
      "grandTotal",
      "validUntil",
      "customMessage",
      "salesOwnerName",
      "salesOwnerPhone",
      "agencyName",
    ],
    active: true,
  },
  {
    key: "QUOTATION_REMINDER",
    name: "Quotation Follow-up / Expiry Reminder",
    category: "QUOTATION",
    subject: "Reminder: Quotation {{quotationNumber}} expires on {{validUntil}}",
    htmlBody: wrapEmailLayout({
      badge: "Quotation Reminder",
      title: "Quotation {{quotationNumber}} Follow-Up",
      bodyHtml: `<p>Dear <strong>{{clientName}}</strong>,</p>
<p>This is a friendly reminder regarding Quotation <strong>{{quotationNumber}}</strong> for <strong>{{service}}</strong> ({{grandTotal}}), valid until <strong>{{validUntil}}</strong>.</p>
<p>{{customMessage}}</p>
<p>Reply anytime or reach out to {{salesOwnerName}} if you have questions or need updates.</p>`,
    }),
    textBody:
      "Dear {{clientName}},\n\nReminder regarding Quotation {{quotationNumber}} for {{service}} ({{grandTotal}}), valid until {{validUntil}}.\n{{customMessage}}\n\nRegards,\n{{salesOwnerName}} — {{agencyName}}",
    allowedVariables: [
      "clientName",
      "quotationNumber",
      "service",
      "grandTotal",
      "validUntil",
      "customMessage",
      "salesOwnerName",
      "agencyName",
    ],
    active: true,
  },
  {
    key: "WORK_ORDER_STARTED",
    name: "Work Order Assigned & Kickoff",
    category: "WORK",
    subject: "Work Order {{workCode}} Kickoff — {{workTitle}}",
    htmlBody: wrapEmailLayout({
      badge: "Work Order Started",
      title: "{{workCode}} — {{workTitle}}",
      bodyHtml: `<p>Dear <strong>{{clientName}}</strong>,</p>
<p>Your work order <strong>{{workCode}}</strong> for <strong>{{service}}</strong> has been kicked off with our execution team.</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="8" style="margin:16px 0;background:#fafafa;border:1px solid #e5e5e5;border-radius:8px;font-size:13px;">
  <tr><td style="color:#737373;">Work Order</td><td style="font-weight:600;text-align:right;">{{workCode}}</td></tr>
  <tr><td style="color:#737373;">Execution Lead</td><td style="font-weight:600;text-align:right;">{{assigneeName}}</td></tr>
  <tr><td style="color:#737373;">Target Deadline</td><td style="font-weight:600;text-align:right;">{{deadline}}</td></tr>
</table>
<p>{{customMessage}}</p>`,
    }),
    textBody:
      "Dear {{clientName}},\n\nYour work order {{workCode}} ({{workTitle}}) for {{service}} has started.\nExecution Lead: {{assigneeName}}\nTarget Deadline: {{deadline}}\n\n{{customMessage}}",
    allowedVariables: [
      "clientName",
      "workCode",
      "workTitle",
      "service",
      "assigneeName",
      "deadline",
      "customMessage",
      "agencyName",
    ],
    active: true,
  },
  {
    key: "PROJECT_PROGRESS_UPDATE",
    name: "Project Progress Update",
    category: "WORK",
    subject: "Progress Update ({{progress}}%): {{workCode}} — {{workTitle}}",
    htmlBody: wrapEmailLayout({
      badge: "Project Progress",
      title: "{{workCode}} is {{progress}}% Complete",
      bodyHtml: `<p>Dear <strong>{{clientName}}</strong>,</p>
<p>Here is the latest progress update for your work order <strong>{{workCode}} — {{workTitle}}</strong>:</p>
<div style="margin:14px 0;padding:12px 14px;background:#fafafa;border:1px solid #e5e5e5;border-radius:8px;">
  <div style="font-size:13px;font-weight:600;">Status: {{status}} · Progress: {{progress}}%</div>
  <p style="margin:8px 0 0;color:#404040;">{{progressNote}}</p>
</div>
<p>Target completion date: <strong>{{deadline}}</strong>.</p>`,
    }),
    textBody:
      "Dear {{clientName}},\n\nProgress update for {{workCode}} ({{workTitle}}):\nStatus: {{status}} ({{progress}}%)\nNotes: {{progressNote}}\nTarget Deadline: {{deadline}}",
    allowedVariables: [
      "clientName",
      "workCode",
      "workTitle",
      "status",
      "progress",
      "progressNote",
      "deadline",
      "agencyName",
    ],
    active: true,
  },
  {
    key: "WORK_MILESTONE_COMPLETED",
    name: "Work Deliverable Submitted / Ready for Review",
    category: "WORK",
    subject: "Deliverable Ready: {{workCode}} — {{workTitle}}",
    htmlBody: wrapEmailLayout({
      badge: "Milestone Update",
      title: "Deliverables Prepared for {{workCode}}",
      bodyHtml: `<p>Dear <strong>{{clientName}}</strong>,</p>
<p>Our execution team has submitted milestone deliverables for <strong>{{workCode}} — {{workTitle}}</strong> for quality review.</p>
<p>{{progressNote}}</p>
<p>We will confirm once final QA sign-off is complete.</p>`,
    }),
    textBody:
      "Dear {{clientName}},\n\nMilestone deliverables for {{workCode}} ({{workTitle}}) are ready for QA review.\n{{progressNote}}",
    allowedVariables: ["clientName", "workCode", "workTitle", "progressNote", "agencyName"],
    active: true,
  },
  {
    key: "WORK_COMPLETION",
    name: "Work Order Completed & Delivered",
    category: "WORK",
    subject: "Completed: {{workCode}} — {{workTitle}} | {{agencyName}}",
    htmlBody: wrapEmailLayout({
      badge: "Work Completed",
      title: "Project Delivery Confirmed",
      bodyHtml: `<p>Dear <strong>{{clientName}}</strong>,</p>
<p>We are pleased to let you know that <strong>{{workCode}} — {{workTitle}}</strong> has been completed and approved.</p>
<p>{{customMessage}}</p>
<p>Thank you for choosing <strong>{{agencyName}}</strong>!</p>`,
    }),
    textBody:
      "Dear {{clientName}},\n\nWork Order {{workCode}} ({{workTitle}}) is now COMPLETED.\n{{customMessage}}\n\nThank you for working with {{agencyName}}.",
    allowedVariables: ["clientName", "workCode", "workTitle", "customMessage", "agencyName"],
    active: true,
  },
  {
    key: "ADVANCE_PAYMENT_REQUEST",
    name: "Advance / Milestone Payment Request",
    category: "PAYMENT",
    subject: "Payment Request ({{paymentCode}}): {{amountDue}} due {{dueDate}}",
    htmlBody: wrapEmailLayout({
      badge: "Payment Request",
      title: "Advance / Milestone Payment Request",
      bodyHtml: `<p>Dear <strong>{{clientName}}</strong>,</p>
<p>Please find below the payment request for <strong>{{paymentMilestone}}</strong> ({{relatedCode}}):</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="8" style="margin:16px 0;background:#fafafa;border:1px solid #e5e5e5;border-radius:8px;font-size:13px;">
  <tr><td style="color:#737373;">Payment Reference</td><td style="font-weight:600;text-align:right;">{{paymentCode}}</td></tr>
  <tr><td style="color:#737373;">Milestone</td><td style="font-weight:600;text-align:right;">{{paymentMilestone}}</td></tr>
  <tr><td style="color:#737373;">Amount Due</td><td style="font-weight:700;text-align:right;color:#C5161D;">{{amountDue}}</td></tr>
  <tr><td style="color:#737373;">Due Date</td><td style="font-weight:600;text-align:right;">{{dueDate}}</td></tr>
</table>
<p>{{notes}}</p>`,
    }),
    textBody:
      "Dear {{clientName}},\n\nPayment Request {{paymentCode}} for {{paymentMilestone}} ({{relatedCode}}).\nAmount Due: {{amountDue}}\nDue Date: {{dueDate}}\n{{notes}}",
    allowedVariables: [
      "clientName",
      "paymentCode",
      "paymentMilestone",
      "relatedCode",
      "amountDue",
      "dueDate",
      "notes",
      "agencyName",
    ],
    active: true,
  },
  {
    key: "PAYMENT_RECEIVED",
    name: "Payment Received Confirmation",
    category: "PAYMENT",
    subject: "Payment Receipt {{paymentCode}} — {{amountReceived}} Received",
    htmlBody: wrapEmailLayout({
      badge: "Payment Receipt",
      title: "Payment Received",
      bodyHtml: `<p>Dear <strong>{{clientName}}</strong>,</p>
<p>We acknowledge receipt of <strong>{{amountReceived}}</strong> towards <strong>{{paymentMilestone}}</strong> ({{paymentCode}}).</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="8" style="margin:16px 0;background:#fafafa;border:1px solid #e5e5e5;border-radius:8px;font-size:13px;">
  <tr><td style="color:#737373;">Method / Reference</td><td style="font-weight:600;text-align:right;">{{paymentMethod}} · {{referenceId}}</td></tr>
  <tr><td style="color:#737373;">Payment Date</td><td style="font-weight:600;text-align:right;">{{paymentDate}}</td></tr>
  <tr><td style="color:#737373;">Remaining Balance</td><td style="font-weight:600;text-align:right;">{{balanceRemaining}}</td></tr>
</table>`,
    }),
    textBody:
      "Dear {{clientName}},\n\nPayment of {{amountReceived}} received for {{paymentMilestone}} ({{paymentCode}}).\nMethod: {{paymentMethod}} ({{referenceId}})\nDate: {{paymentDate}}\nBalance Remaining: {{balanceRemaining}}",
    allowedVariables: [
      "clientName",
      "paymentCode",
      "paymentMilestone",
      "amountReceived",
      "paymentMethod",
      "referenceId",
      "paymentDate",
      "balanceRemaining",
      "agencyName",
    ],
    active: true,
  },
  {
    key: "PAYMENT_DUE_REMINDER",
    name: "Upcoming Payment Due Reminder",
    category: "PAYMENT",
    subject: "Payment Reminder: {{amountDue}} due on {{dueDate}} ({{paymentCode}})",
    htmlBody: wrapEmailLayout({
      badge: "Payment Due Reminder",
      title: "Upcoming Payment Due",
      bodyHtml: `<p>Dear <strong>{{clientName}}</strong>,</p>
<p>This is a reminder that <strong>{{balanceRemaining}}</strong> for <strong>{{paymentMilestone}}</strong> ({{paymentCode}}) is due on <strong>{{dueDate}}</strong>.</p>
<p>{{notes}}</p>`,
    }),
    textBody:
      "Dear {{clientName}},\n\nReminder: {{balanceRemaining}} for {{paymentMilestone}} ({{paymentCode}}) is due on {{dueDate}}.\n{{notes}}",
    allowedVariables: [
      "clientName",
      "paymentCode",
      "paymentMilestone",
      "amountDue",
      "balanceRemaining",
      "dueDate",
      "notes",
      "agencyName",
    ],
    active: true,
  },
  {
    key: "OVERDUE_PAYMENT",
    name: "Overdue Payment Notice",
    category: "PAYMENT",
    subject: "Overdue Payment Notice: {{paymentCode}} ({{balanceRemaining}})",
    htmlBody: wrapEmailLayout({
      badge: "Overdue Notice",
      title: "Payment Overdue — {{paymentCode}}",
      bodyHtml: `<p>Dear <strong>{{clientName}}</strong>,</p>
<p>Our records indicate that payment <strong>{{paymentCode}}</strong> for <strong>{{paymentMilestone}}</strong> with outstanding balance <strong>{{balanceRemaining}}</strong> passed its due date (<strong>{{dueDate}}</strong>).</p>
<p>Please arrange settlement at your earliest convenience or reply if payment has already been initiated.</p>`,
    }),
    textBody:
      "Dear {{clientName}},\n\nPayment {{paymentCode}} for {{paymentMilestone}} (Balance: {{balanceRemaining}}) was due on {{dueDate}} and is currently overdue.",
    allowedVariables: [
      "clientName",
      "paymentCode",
      "paymentMilestone",
      "balanceRemaining",
      "dueDate",
      "agencyName",
    ],
    active: true,
  },
  {
    key: "FINAL_PAYMENT_CONFIRMATION",
    name: "Final Payment Settled Confirmation",
    category: "PAYMENT",
    subject: "Final Payment Settled — Thank You ({{paymentCode}})",
    htmlBody: wrapEmailLayout({
      badge: "Account Settled",
      title: "Final Payment Confirmed",
      bodyHtml: `<p>Dear <strong>{{clientName}}</strong>,</p>
<p>Thank you! All milestone payments for <strong>{{relatedCode}}</strong> ({{paymentCode}}) totaling <strong>{{amountReceived}}</strong> have been received and verified.</p>
<p>We appreciate your business with <strong>{{agencyName}}</strong>.</p>`,
    }),
    textBody:
      "Dear {{clientName}},\n\nFinal payment settled for {{relatedCode}} ({{paymentCode}}), total received: {{amountReceived}}. Thank you for working with {{agencyName}}!",
    allowedVariables: [
      "clientName",
      "paymentCode",
      "relatedCode",
      "amountReceived",
      "agencyName",
    ],
    active: true,
  },
  {
    key: "FINAL_BILL_ISSUED",
    name: "Final Bill / Invoice Issued",
    category: "PAYMENT",
    subject: "Invoice {{invoiceNumber}} for {{workCode}} — {{agencyName}}",
    htmlBody: wrapEmailLayout({
      badge: "Final Invoice",
      title: "Invoice {{invoiceNumber}}",
      bodyHtml: `<p>Dear <strong>{{clientName}}</strong>,</p>
<p>{{customMessage}}</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="8" style="margin:16px 0;background:#fafafa;border:1px solid #e5e5e5;border-radius:8px;font-size:13px;">
  <tr><td style="color:#737373;">Invoice Number</td><td style="font-weight:700;text-align:right;">{{invoiceNumber}}</td></tr>
  <tr><td style="color:#737373;">Work Order</td><td style="font-weight:600;text-align:right;">{{workCode}}</td></tr>
  <tr><td style="color:#737373;">Issue Date</td><td style="font-weight:600;text-align:right;">{{issueDate}}</td></tr>
  <tr><td style="color:#737373;">Invoice Total</td><td style="font-weight:700;text-align:right;">{{grandTotal}}</td></tr>
  <tr><td style="color:#737373;">Verified Paid</td><td style="font-weight:600;text-align:right;color:#15803d;">{{verifiedPaid}}</td></tr>
  <tr><td style="color:#737373;">Outstanding Balance</td><td style="font-weight:700;text-align:right;color:#C5161D;">{{outstandingBalance}}</td></tr>
</table>`,
    }),
    textBody:
      "Dear {{clientName}},\n\n{{customMessage}}\n\nInvoice: {{invoiceNumber}}\nWork Order: {{workCode}}\nIssue Date: {{issueDate}}\nInvoice Total: {{grandTotal}}\nVerified Paid: {{verifiedPaid}}\nOutstanding Balance: {{outstandingBalance}}\n\nRegards,\n{{agencyName}}",
    allowedVariables: [
      "clientName",
      "invoiceNumber",
      "workCode",
      "issueDate",
      "grandTotal",
      "verifiedPaid",
      "outstandingBalance",
      "customMessage",
      "agencyName",
    ],
    active: true,
  },
];

export async function ensureDefaultTemplates() {
  const ops = DEFAULT_EMAIL_TEMPLATES.map((tpl) => ({
    updateOne: {
      filter: { key: tpl.key },
      update: { $setOnInsert: { ...tpl, version: 1 } },
      upsert: true,
    },
  }));
  if (ops.length > 0) {
    await EmailTemplate.bulkWrite(ops, { ordered: false });
  }
}

export async function getTemplateByKey(key) {
  await ensureDefaultTemplates();
  return EmailTemplate.findOne({ key });
}

export function renderTemplateContent(template, rawVariables = {}) {
  const vars = {
    agencyName: "MAAAD Agency",
    ...rawVariables,
  };

  const replaceInSubjectOrText = (source) =>
    String(source || "").replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key) =>
      String(vars[key] ?? "")
    );

  const replaceInHtml = (source) =>
    String(source || "").replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key) =>
      escapeHtml(vars[key] ?? "")
    );

  return {
    subject: replaceInSubjectOrText(template.subject).slice(0, 300),
    htmlBody: replaceInHtml(template.htmlBody),
    textBody: replaceInSubjectOrText(template.textBody),
  };
}
