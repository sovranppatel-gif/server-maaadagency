import mongoose from "mongoose";
import { Counter } from "./Counter.js";
import { toJSONPlugin } from "./plugins.js";

export const QUOTATION_STATUSES = [
  "DRAFT",
  "PENDING_APPROVAL",
  "APPROVED",
  "SENT",
  "ACCEPTED",
  "REJECTED",
  "EXPIRED",
  "REVISION_REQUESTED",
];

export const QUOTATION_APPROVAL_STATUSES = [
  "NOT_SUBMITTED",
  "PENDING",
  "APPROVED",
  "REJECTED",
  "REVISION_REQUESTED",
];

export const CUSTOMER_DECISION_STATUSES = [
  "NOT_SENT",
  "SENT",
  "ACCEPTED",
  "REJECTED",
  "CHANGES_REQUESTED",
];

export const CUSTOMER_DECISION_EVIDENCE_TYPES = [
  "EMAIL",
  "WHATSAPP",
  "SIGNED_DOCUMENT",
  "IN_PERSON",
  "PHONE_CALL",
  "OTHER",
];

const lineItemSchema = new mongoose.Schema(
  {
    serviceId: { type: mongoose.Schema.Types.ObjectId, ref: "Service" },
    serviceName: { type: String, required: true, trim: true, maxlength: 160 },
    description: { type: String, default: "", trim: true, maxlength: 2000 },
    quantityMilli: { type: Number, required: true, min: 1, max: 1_000_000_000 },
    unit: { type: String, required: true, trim: true, maxlength: 40 },
    unitRatePaise: { type: Number, required: true, min: 0, max: Number.MAX_SAFE_INTEGER },
    discountBps: { type: Number, required: true, min: 0, max: 10_000, default: 0 },
    taxRateBps: { type: Number, required: true, min: 0, max: 10_000, default: 0 },
    subtotalPaise: { type: Number, required: true, min: 0, max: Number.MAX_SAFE_INTEGER },
    discountPaise: { type: Number, required: true, min: 0, max: Number.MAX_SAFE_INTEGER },
    taxPaise: { type: Number, required: true, min: 0, max: Number.MAX_SAFE_INTEGER },
    totalPaise: { type: Number, required: true, min: 0, max: Number.MAX_SAFE_INTEGER },
  },
  { _id: true }
);
lineItemSchema.plugin(toJSONPlugin);

const totalsSchema = new mongoose.Schema(
  {
    subtotalPaise: { type: Number, required: true, min: 0, max: Number.MAX_SAFE_INTEGER },
    discountPaise: { type: Number, required: true, min: 0, max: Number.MAX_SAFE_INTEGER },
    taxPaise: { type: Number, required: true, min: 0, max: Number.MAX_SAFE_INTEGER },
    grandTotalPaise: { type: Number, required: true, min: 0, max: Number.MAX_SAFE_INTEGER },
  },
  { _id: false }
);

const clientSnapshotSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    company: String,
    phone: String,
    email: String,
  },
  { _id: false }
);

const customerDecisionSchema = new mongoose.Schema(
  {
    outcome: { type: String, enum: ["ACCEPTED", "REJECTED", "CHANGES_REQUESTED"], required: true },
    evidenceType: { type: String, enum: CUSTOMER_DECISION_EVIDENCE_TYPES, default: "OTHER" },
    evidenceReference: { type: String, trim: true, maxlength: 300, default: "" },
    note: { type: String, default: "" },
    negotiationRequired: { type: Boolean, default: false },
    followUpDate: Date,
    decidedAt: { type: Date, required: true },
    recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    recordedByName: { type: String, trim: true, default: "" },
    quotationVersion: { type: Number },
  },
  { _id: false }
);

const versionSnapshotSchema = new mongoose.Schema(
  {
    version: { type: Number, required: true },
    status: { type: String, enum: QUOTATION_STATUSES, required: true },
    approvalStatus: { type: String, enum: QUOTATION_APPROVAL_STATUSES, required: true },
    lineItems: { type: [lineItemSchema], required: true },
    totals: { type: totalsSchema, required: true },
    clientDetails: { type: clientSnapshotSchema, required: true },
    leadCode: String,
    validFrom: { type: Date, required: true },
    validUntil: { type: Date, required: true },
    currency: { type: String, enum: ["INR"], default: "INR" },
    title: { type: String, default: "" },
    preparedByName: { type: String, default: "" },
    scopeOfWork: { type: String, default: "" },
    deliverables: { type: String, default: "" },
    estimatedTimeline: { type: String, default: "" },
    exclusions: { type: String, default: "" },
    advancePaymentType: { type: String, enum: ["NONE", "PERCENTAGE", "FIXED_INR"], default: "NONE" },
    advancePaymentValue: { type: Number, default: 0 },
    advancePaymentValueUnit: { type: String, enum: ["BASIS_POINTS", "PAISE"] },
    paymentMilestones: { type: String, default: "" },
    paymentTerms: { type: String, default: "" },
    termsAndConditions: { type: String, default: "" },
    internalNotes: { type: String, default: "" },
    approvedAt: Date,
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    approvedByName: String,
    sentAt: Date,
    sentBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    sentByName: String,
    sentMethod: { type: String, enum: ["EMAIL", "WHATSAPP", "IN_PERSON", "OTHER"] },
    sentVersion: Number,
    sentReference: { type: String, default: "" },
    sentNote: { type: String, default: "" },
    rejectionType: { type: String, enum: ["APPROVAL", "CUSTOMER"] },
    rejectionCategory: { type: String, default: "" },
    rejectionReason: String,
    revisionReason: String,
    revisionRequestedAt: Date,
    revisionRequestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    customerDecisionStatus: {
      type: String,
      enum: CUSTOMER_DECISION_STATUSES,
      default: "NOT_SENT",
    },
    customerDecisionVerificationStatus: {
      type: String,
      enum: ["NONE", "PENDING_VERIFICATION", "VERIFIED"],
      default: "NONE",
    },
    customerDecisionVerifiedAt: Date,
    customerDecisionVerifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    customerDecisionVerifiedByName: String,
    customerDecisionVerificationNote: { type: String, default: "" },
    customerDecision: { type: customerDecisionSchema, default: undefined },
    convertedWorkId: { type: mongoose.Schema.Types.ObjectId, ref: "Work" },
    convertedWorkCode: String,
    convertedAt: Date,
    capturedAt: { type: Date, required: true },
  },
  { _id: false }
);

const historySchema = new mongoose.Schema(
  {
    action: { type: String, required: true },
    fromStatus: { type: String, enum: QUOTATION_STATUSES },
    toStatus: { type: String, enum: QUOTATION_STATUSES },
    version: { type: Number, required: true },
    actorId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    actorName: { type: String, required: true },
    note: String,
    idempotencyKey: String,
    at: { type: Date, default: Date.now },
  },
  { _id: true }
);
historySchema.plugin(toJSONPlugin);

const quotationSchema = new mongoose.Schema(
  {
    quotationNumber: { type: String, unique: true, index: true },
    leadId: { type: mongoose.Schema.Types.ObjectId, ref: "Lead", index: true },
    leadCode: String,
    clientId: { type: mongoose.Schema.Types.ObjectId, ref: "Client", required: true, index: true },
    clientDetails: { type: clientSnapshotSchema, required: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    createdByEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", index: true },
    assignedSalesEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", index: true },
    followUpId: { type: mongoose.Schema.Types.ObjectId, ref: "LeadFollowUp", index: true },
    creationIdempotencyKey: { type: String, required: true, select: false },
    version: { type: Number, required: true, default: 1, min: 1 },
    financialScheduledPaise: { type: Number, min: 0, max: Number.MAX_SAFE_INTEGER },
    financialScheduleRevision: { type: Number, default: 0, min: 0 },
    status: { type: String, enum: QUOTATION_STATUSES, required: true, default: "DRAFT", index: true },
    approvalStatus: {
      type: String,
      enum: QUOTATION_APPROVAL_STATUSES,
      required: true,
      default: "NOT_SUBMITTED",
      index: true,
    },
    title: { type: String, default: "" },
    preparedByName: { type: String, default: "" },
    scopeOfWork: { type: String, default: "" },
    deliverables: { type: String, default: "" },
    estimatedTimeline: { type: String, default: "" },
    exclusions: { type: String, default: "" },
    advancePaymentType: { type: String, enum: ["NONE", "PERCENTAGE", "FIXED_INR"], default: "NONE" },
    advancePaymentValue: { type: Number, default: 0, min: 0 },
    advancePaymentValueUnit: { type: String, enum: ["BASIS_POINTS", "PAISE"] },
    paymentMilestones: { type: String, default: "" },
    lineItems: { type: [lineItemSchema], required: true },
    totals: { type: totalsSchema, required: true },
    validFrom: { type: Date, required: true },
    validUntil: { type: Date, required: true, index: true },
    currency: { type: String, enum: ["INR"], default: "INR" },
    paymentTerms: { type: String, default: "" },
    termsAndConditions: { type: String, default: "" },
    internalNotes: { type: String, default: "" },
    approvedAt: Date,
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    approvedByName: String,
    sentAt: Date,
    sentBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    sentByName: String,
    sentMethod: { type: String, enum: ["EMAIL", "WHATSAPP", "IN_PERSON", "OTHER"] },
    sentReference: { type: String, default: "" },
    sentNote: { type: String, default: "" },
    sentVersion: Number,
    rejectionType: { type: String, enum: ["APPROVAL", "CUSTOMER"] },
    rejectionCategory: { type: String, default: "" },
    rejectionReason: String,
    revisionReason: String,
    revisionRequestedAt: Date,
    revisionRequestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    changeRequestDetails: {
      requestedAmountPaise: { type: Number, min: 0 },
      requestedChanges: { type: String, default: "" },
      followUpDate: Date,
    },
    customerDecisionStatus: {
      type: String,
      enum: CUSTOMER_DECISION_STATUSES,
      default: "NOT_SENT",
      index: true,
    },
    customerDecisionVerificationStatus: {
      type: String,
      enum: ["NONE", "PENDING_VERIFICATION", "VERIFIED"],
      default: "NONE",
      index: true,
    },
    customerDecisionVerifiedAt: Date,
    customerDecisionVerifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    customerDecisionVerifiedByName: String,
    customerDecisionVerificationNote: { type: String, default: "" },
    customerDecision: { type: customerDecisionSchema, default: undefined },
    customerDecisionHistory: { type: [customerDecisionSchema], default: [] },
    convertedWorkId: { type: mongoose.Schema.Types.ObjectId, ref: "Work", index: true },
    convertedWorkCode: String,
    convertedAt: Date,
    convertedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    convertedByName: String,
    versions: { type: [versionSnapshotSchema], default: [] },
    history: { type: [historySchema], default: [] },
  },
  { timestamps: true }
);

quotationSchema.pre("validate", async function assignQuotationNumber() {
  if (this.quotationNumber) return;
  const seq = await Counter.next("quotation");
  this.quotationNumber = `QT-${String(seq).padStart(5, "0")}`;
});

quotationSchema.plugin(toJSONPlugin);
quotationSchema.index({ createdBy: 1, creationIdempotencyKey: 1 }, { unique: true });
quotationSchema.index({ status: 1, createdAt: -1 });
quotationSchema.index({ leadId: 1, createdAt: -1 });

export const Quotation = mongoose.model("Quotation", quotationSchema);
