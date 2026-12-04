import mongoose from "mongoose";
import { toJSONPlugin, codePlugin } from "./plugins.js";

export const PAYMENT_STATUSES = ["UNPAID", "PARTIALLY_PAID", "PAID", "OVERDUE", "CANCELLED"];
export const PAYMENT_METHODS = ["UPI", "BANK_TRANSFER", "CASH", "CARD", "CHEQUE", "GATEWAY", "OTHER"];
export const PAYMENT_VERIFICATION_STATUSES = ["NONE", "PENDING_VERIFICATION", "VERIFIED", "REJECTED"];

const paymentAuditSchema = new mongoose.Schema(
  {
    action: { type: String, required: true },
    actorId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    actorName: { type: String, default: "System" },
    amountPaise: Number,
    note: { type: String, default: "" },
    at: { type: Date, default: Date.now },
  },
  { _id: true }
);
paymentAuditSchema.plugin(toJSONPlugin);

const paymentTransactionSchema = new mongoose.Schema(
  {
    entryType: { type: String, enum: ["PAYMENT", "REVERSAL"], default: "PAYMENT" },
    paymentType: { type: String, enum: ["ADVANCE", "PARTIAL", "FINAL"], default: "PARTIAL" },
    amountPaise: { type: Number, required: true, min: 1 },
    paymentDate: { type: Date, required: true, default: Date.now },
    paymentMethod: { type: String, enum: PAYMENT_METHODS, default: "BANK_TRANSFER" },
    referenceId: { type: String, trim: true, maxlength: 200, default: "" },
    proofName: { type: String, trim: true, maxlength: 255, default: "" },
    proofReference: { type: String, trim: true, maxlength: 1000, default: "" },
    proofAssetId: { type: mongoose.Schema.Types.ObjectId, ref: "FileAsset" },
    notes: { type: String, trim: true, maxlength: 2000, default: "" },
    recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    recordedByName: { type: String, default: "" },
    recordedByRole: { type: String, default: "" },
    verificationStatus: {
      type: String,
      enum: ["PENDING_VERIFICATION", "VERIFIED", "REJECTED"],
      default: "PENDING_VERIFICATION",
    },
    verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    verifiedByName: { type: String, default: "" },
    verifiedAt: Date,
    rejectionReason: { type: String, trim: true, maxlength: 1000, default: "" },
    linkedPromiseId: { type: mongoose.Schema.Types.ObjectId, ref: "PaymentPromise" },
    reversalOfTransactionId: { type: mongoose.Schema.Types.ObjectId },
    idempotencyKey: { type: String, trim: true, default: "" },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: true }
);
paymentTransactionSchema.plugin(toJSONPlugin);

const paymentRecordSchema = new mongoose.Schema(
  {
    workId: { type: mongoose.Schema.Types.ObjectId, ref: "Work", index: true },
    workCode: { type: String, trim: true, default: "" },
    quotationId: { type: mongoose.Schema.Types.ObjectId, ref: "Quotation", index: true },
    quotationVersion: { type: Number, min: 1 },
    quotationNumber: { type: String, trim: true, default: "" },
    leadId: { type: mongoose.Schema.Types.ObjectId, ref: "Lead", index: true },
    clientId: { type: mongoose.Schema.Types.ObjectId, ref: "Client", required: true, index: true },
    clientName: { type: String, required: true, trim: true },
    salesEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", index: true },
    executionEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", index: true },
    approvedTotalPaise: { type: Number, required: true, min: 0, max: Number.MAX_SAFE_INTEGER },
    paymentMilestone: { type: String, required: true, trim: true, maxlength: 200 },
    amountDuePaise: { type: Number, required: true, min: 0, max: Number.MAX_SAFE_INTEGER },
    dueDate: { type: Date, index: true },
    // Strictly reflects Admin-verified transactions only; promises & pending items are excluded.
    amountReceivedPaise: { type: Number, default: 0, min: 0 },
    legacyVerifiedAmountPaise: { type: Number, min: 0 },
    paymentDate: Date,
    paymentMethod: { type: String, enum: PAYMENT_METHODS, default: "BANK_TRANSFER" },
    referenceId: { type: String, trim: true, maxlength: 200, default: "" },
    status: { type: String, enum: PAYMENT_STATUSES, default: "UNPAID", index: true },
    verificationStatus: {
      type: String,
      enum: PAYMENT_VERIFICATION_STATUSES,
      default: "NONE",
      index: true,
    },
    verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    verifiedByName: { type: String, default: "" },
    verifiedAt: Date,
    notes: { type: String, trim: true, maxlength: 2000, default: "" },
    sourceKey: { type: String, trim: true, default: undefined },
    lastReminderSentAt: Date,
    transactions: { type: [paymentTransactionSchema], default: [] },
    auditHistory: { type: [paymentAuditSchema], default: [] },
  },
  { timestamps: true, optimisticConcurrency: true }
);

paymentRecordSchema.plugin(toJSONPlugin);
paymentRecordSchema.plugin(codePlugin, { prefix: "PMT", counter: "payment", pad: 4 });
paymentRecordSchema.index({ status: 1, dueDate: 1 });
paymentRecordSchema.index({ "transactions.idempotencyKey": 1 }, { sparse: true });
paymentRecordSchema.index({ sourceKey: 1 }, { unique: true, sparse: true });

export const PaymentRecord = mongoose.model("PaymentRecord", paymentRecordSchema);
