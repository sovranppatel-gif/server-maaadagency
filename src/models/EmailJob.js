import mongoose from "mongoose";
import { toJSONPlugin } from "./plugins.js";

export const EMAIL_JOB_STATUSES = [
  "QUEUED",
  "PROCESSING",
  "SENT",
  "FAILED",
  "CANCELLED",
  "SUPPRESSED",
];

const emailJobSchema = new mongoose.Schema(
  {
    templateKey: { type: String, required: true, index: true },
    templateVersion: { type: Number, default: 1 },
    category: {
      type: String,
      enum: ["SECURITY", "QUOTATION", "WORK", "PAYMENT", "MANUAL"],
      default: "MANUAL",
      index: true,
    },
    recipientEmail: { type: String, required: true, lowercase: true, trim: true, index: true },
    recipientName: { type: String, trim: true, default: "" },
    relatedModel: { type: String, enum: ["User", "Lead", "Quotation", "Work", "PaymentRecord", "FinalBill", "Client", "None"], default: "None" },
    relatedId: { type: mongoose.Schema.Types.ObjectId, index: true },
    relatedCode: { type: String, trim: true, default: "" },
    leadId: { type: mongoose.Schema.Types.ObjectId, ref: "Lead", index: true },
    clientId: { type: mongoose.Schema.Types.ObjectId, ref: "Client", index: true },
    quotationId: { type: mongoose.Schema.Types.ObjectId, ref: "Quotation", index: true },
    workId: { type: mongoose.Schema.Types.ObjectId, ref: "Work", index: true },
    paymentId: { type: mongoose.Schema.Types.ObjectId, ref: "PaymentRecord", index: true },
    billId: { type: mongoose.Schema.Types.ObjectId, ref: "FinalBill", index: true },
    variables: { type: mongoose.Schema.Types.Mixed, default: {} },
    subject: { type: String, required: true, trim: true, maxlength: 300 },
    htmlBody: { type: String, required: true, maxlength: 50000 },
    textBody: { type: String, required: true, maxlength: 20000 },
    attachmentType: { type: String, enum: ["NONE", "QUOTATION_PDF", "FINAL_BILL_PDF"], default: "NONE" },
    attachmentVersion: Number,
    scheduledAt: { type: Date, default: Date.now, index: true },
    nextAttemptAt: { type: Date, default: Date.now, index: true },
    status: { type: String, enum: EMAIL_JOB_STATUSES, default: "QUEUED", index: true },
    attemptCount: { type: Number, default: 0, min: 0 },
    maxAttempts: { type: Number, default: 3, min: 1 },
    provider: { type: String, default: "" },
    providerMessageId: { type: String, default: "", index: true },
    deliveryEvent: { type: String, default: "" },
    deliveryEventAt: Date,
    idempotencyKey: { type: String, trim: true },
    lastError: { type: String, default: "" },
    suppressionReason: { type: String, default: "" },
    approvalRequired: { type: Boolean, default: false, index: true },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    approvedByName: { type: String, default: "" },
    approvedAt: Date,
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    createdByName: { type: String, default: "" },
    processedAt: Date,
    auditHistory: {
      type: [
        new mongoose.Schema(
          {
            event: { type: String, required: true },
            actor: { type: String, default: "System" },
            note: { type: String, default: "" },
            at: { type: Date, default: Date.now },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
  },
  { timestamps: true }
);

emailJobSchema.plugin(toJSONPlugin);
emailJobSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });
emailJobSchema.index({ status: 1, approvalRequired: 1, nextAttemptAt: 1 });

export const EmailJob = mongoose.model("EmailJob", emailJobSchema);
