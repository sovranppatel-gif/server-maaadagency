import mongoose from "mongoose";
import { toJSONPlugin, codePlugin } from "./plugins.js";

export const PAYMENT_STATUSES = ["UNPAID", "PARTIALLY_PAID", "PAID", "OVERDUE", "CANCELLED"];
export const PAYMENT_METHODS = ["UPI", "BANK_TRANSFER", "CASH", "CARD", "CHEQUE", "GATEWAY", "OTHER"];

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

const paymentRecordSchema = new mongoose.Schema(
  {
    workId: { type: mongoose.Schema.Types.ObjectId, ref: "Work", index: true },
    workCode: { type: String, trim: true, default: "" },
    quotationId: { type: mongoose.Schema.Types.ObjectId, ref: "Quotation", index: true },
    quotationNumber: { type: String, trim: true, default: "" },
    leadId: { type: mongoose.Schema.Types.ObjectId, ref: "Lead", index: true },
    clientId: { type: mongoose.Schema.Types.ObjectId, ref: "Client", required: true, index: true },
    clientName: { type: String, required: true, trim: true },
    salesEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", index: true },
    executionEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", index: true },
    approvedTotalPaise: { type: Number, required: true, min: 0 },
    paymentMilestone: { type: String, required: true, trim: true, maxlength: 200 },
    amountDuePaise: { type: Number, required: true, min: 0 },
    dueDate: { type: Date, index: true },
    amountReceivedPaise: { type: Number, default: 0, min: 0 },
    paymentDate: Date,
    paymentMethod: { type: String, enum: PAYMENT_METHODS, default: "BANK_TRANSFER" },
    referenceId: { type: String, trim: true, maxlength: 200, default: "" },
    status: { type: String, enum: PAYMENT_STATUSES, default: "UNPAID", index: true },
    verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    verifiedByName: { type: String, default: "" },
    verifiedAt: Date,
    notes: { type: String, trim: true, maxlength: 2000, default: "" },
    lastReminderSentAt: Date,
    auditHistory: { type: [paymentAuditSchema], default: [] },
  },
  { timestamps: true }
);

paymentRecordSchema.plugin(toJSONPlugin);
paymentRecordSchema.plugin(codePlugin, { prefix: "PMT", counter: "payment", pad: 4 });
paymentRecordSchema.index({ status: 1, dueDate: 1 });

export const PaymentRecord = mongoose.model("PaymentRecord", paymentRecordSchema);
