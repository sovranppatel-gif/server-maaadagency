import mongoose from "mongoose";
import { toJSONPlugin, codePlugin } from "./plugins.js";

export const PROMISE_STATUSES = [
  "OPEN",
  "FULFILLED",
  "PARTIALLY_FULFILLED",
  "OVERDUE",
  "CANCELLED",
];

const promiseAuditSchema = new mongoose.Schema(
  {
    action: { type: String, required: true },
    actorId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    actorName: { type: String, default: "System" },
    note: { type: String, default: "" },
    at: { type: Date, default: Date.now },
  },
  { _id: true }
);
promiseAuditSchema.plugin(toJSONPlugin);

const paymentPromiseSchema = new mongoose.Schema(
  {
    workId: { type: mongoose.Schema.Types.ObjectId, ref: "Work", required: true, index: true },
    workCode: { type: String, trim: true, default: "" },
    quotationId: { type: mongoose.Schema.Types.ObjectId, ref: "Quotation", index: true },
    clientId: { type: mongoose.Schema.Types.ObjectId, ref: "Client", required: true, index: true },
    clientName: { type: String, required: true, trim: true },
    salesEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", index: true },
    executionEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", index: true },

    promisedAmountPaise: { type: Number, required: true, min: 1 },
    fulfilledAmountPaise: { type: Number, default: 0, min: 0 },
    promisedDate: { type: Date, required: true, index: true },
    customerStatement: { type: String, required: true, trim: true, maxlength: 2000 },
    nextFollowUpDate: Date,
    remarks: { type: String, trim: true, maxlength: 2000, default: "" },
    status: { type: String, enum: PROMISE_STATUSES, default: "OPEN", index: true },

    recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    recordedByName: { type: String, required: true, trim: true },
    recordedByEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee" },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    reviewedByName: { type: String, default: "" },
    reviewedAt: Date,
    linkedPaymentTransactionId: { type: String, default: "" },
    idempotencyKey: { type: String, trim: true },
    auditHistory: { type: [promiseAuditSchema], default: [] },
  },
  { timestamps: true }
);

paymentPromiseSchema.plugin(toJSONPlugin);
paymentPromiseSchema.plugin(codePlugin, { prefix: "PRM", counter: "payment_promise", pad: 4 });
paymentPromiseSchema.index({ workId: 1, promisedDate: 1 });
paymentPromiseSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });

export const PaymentPromise = mongoose.model("PaymentPromise", paymentPromiseSchema);
