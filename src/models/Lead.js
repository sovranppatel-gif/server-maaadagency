import mongoose from "mongoose";
import { toJSONPlugin, codePlugin } from "./plugins.js";
import { activitySchema, attachmentSchema, CALL_RESPONSES, CREATION_SOURCES, LEAD_QUALITIES, LEAD_SOURCES, LEAD_STATUSES, PRIORITIES, ROLES } from "./common.js";

const historicalFollowUpSchema = new mongoose.Schema(
  {
    callDate: Date,
    rawDateLabel: { type: String, trim: true, maxlength: 80 },
    callResponse: { type: String, enum: [...CALL_RESPONSES, null], default: null },
    rawResponse: { type: String, trim: true, maxlength: 1000, default: "" },
    note: { type: String, trim: true, maxlength: 2000, default: "" },
    sourceSheet: { type: String, trim: true, maxlength: 120 },
    sourceRow: Number,
    importJobId: { type: mongoose.Schema.Types.ObjectId, ref: "ImportJob" },
    importedAt: { type: Date, default: Date.now },
  },
  { _id: true }
);
historicalFollowUpSchema.plugin(toJSONPlugin);

const importMetadataSchema = new mongoose.Schema(
  {
    importJobId: { type: mongoose.Schema.Types.ObjectId, ref: "ImportJob" },
    sourceFileName: { type: String, trim: true, maxlength: 255 },
    sourceSheet: { type: String, trim: true, maxlength: 120 },
    sourceRow: Number,
    sourceSerial: { type: String, trim: true, maxlength: 60 },
    rawSource: { type: String, trim: true, maxlength: 200 },
    rawQuality: { type: String, trim: true, maxlength: 120 },
    rawAddress: { type: String, trim: true, maxlength: 500 },
    rawVisitNote: { type: String, trim: true, maxlength: 1000 },
    visitWarnings: { type: [String], default: [] },
    fingerprint: { type: String, index: true, sparse: true },
    importedAt: Date,
  },
  { _id: false }
);

const qualityHistorySchema = new mongoose.Schema(
  {
    fromQuality: { type: String, enum: [...LEAD_QUALITIES, null], default: null },
    toQuality: { type: String, enum: [...LEAD_QUALITIES, null], default: null },
    actor: { type: String, required: true },
    actorId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    actorRole: { type: String, enum: ROLES },
    reason: { type: String, trim: true, maxlength: 500 },
    timestamp: { type: Date, default: Date.now },
  },
  { _id: true }
);
qualityHistorySchema.plugin(toJSONPlugin);

const reassignmentHistorySchema = new mongoose.Schema(
  {
    fromEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", default: null },
    fromEmployeeName: { type: String, trim: true, default: "" },
    toEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", required: true },
    toEmployeeName: { type: String, trim: true, default: "" },
    reassignedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    reassignedByName: { type: String, trim: true, default: "" },
    reason: { type: String, trim: true, maxlength: 500, default: "" },
    timestamp: { type: Date, default: Date.now },
  },
  { _id: true }
);
reassignmentHistorySchema.plugin(toJSONPlugin);

const leadSchema = new mongoose.Schema(
  {
    clientId: { type: mongoose.Schema.Types.ObjectId, ref: "Client", required: true, index: true },
    clientName: { type: String, required: true }, // denormalised for list views
    contactPersonName: { type: String, trim: true },
    phone: { type: String, required: true, index: true },
    alternatePhone: String,
    company: String,
    email: String,

    service: { type: String, required: true, index: true },
    requirement: { type: String, required: true, trim: true },
    description: { type: String, default: "" },
    quantitySizeDimensions: String,
    internalRemarks: String,
    referenceWebsite: String,
    deadline: Date,
    enquiryDate: Date,
    budget: String,
    locationAddress: { type: String, trim: true, maxlength: 500 },
    preferredContactTime: { type: String, trim: true, maxlength: 120 },
    notes: { type: String, trim: true, maxlength: 2000 },

    source: { type: String, enum: LEAD_SOURCES, default: "WhatsApp", index: true },
    creationSource: { type: String, enum: CREATION_SOURCES, default: "ADMIN_MANUAL", index: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true },
    createdByEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", index: true },
    createdByName: { type: String, trim: true },
    createdByRole: { type: String, enum: ROLES },
    priority: { type: String, enum: PRIORITIES, default: "MEDIUM", index: true },
    quality: { type: String, enum: LEAD_QUALITIES, index: true },
    status: { type: String, enum: LEAD_STATUSES, default: "New", index: true },

    assignedEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", index: true },
    assignedDate: Date,
    assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    assignedByName: { type: String, trim: true },
    reassignmentHistory: { type: [reassignmentHistorySchema], default: [] },
    followUpLimit: { type: Number, default: 4, min: 4 },
    followUpReviewRequired: { type: Boolean, default: false, index: true },
    followUpsClosed: { type: Boolean, default: false, index: true },
    followUpsClosedAt: Date,
    followUpsClosedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", select: false },
    dealStatus: {
      type: String,
      enum: ["OPEN", "CLOSURE_REQUESTED", "CLOSED_LOST", "WON"],
      default: "OPEN",
      index: true,
    },
    dealClosureRequest: {
      status: { type: String, enum: ["NONE", "REQUESTED", "APPROVED", "REJECTED"], default: "NONE" },
      reasonCategory: { type: String, default: "" },
      reason: { type: String, default: "" },
      quotationId: { type: mongoose.Schema.Types.ObjectId, ref: "Quotation" },
      quotationNumber: { type: String, default: "" },
      requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      requestedByEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee" },
      requestedByName: { type: String, default: "" },
      requestedAt: Date,
      reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      reviewedByName: { type: String, default: "" },
      reviewedAt: Date,
      reviewNote: { type: String, default: "" },
    },
    conversationId: { type: mongoose.Schema.Types.ObjectId, ref: "Conversation" },
    submissionKey: { type: String, select: false, unique: true, sparse: true },

    attachments: { type: [attachmentSchema], default: [] },
    activity: { type: [activitySchema], default: [] },
    qualityHistory: { type: [qualityHistorySchema], default: [] },
    historicalFollowUps: { type: [historicalFollowUpSchema], default: [] },
    importMetadata: importMetadataSchema,
  },
  { timestamps: true }
);

leadSchema.plugin(toJSONPlugin);
leadSchema.plugin(codePlugin, { prefix: "LD", counter: "lead" });

leadSchema.index({ clientName: "text", requirement: "text", description: "text" });
leadSchema.index({ status: 1, createdAt: -1 });

/** Append an entry to the audit trail shown in the lead detail timeline. */
leadSchema.methods.log = function log(label, actor, description) {
  this.activity.push({ label, actor, description, timestamp: new Date() });
  return this;
};

export const Lead = mongoose.model("Lead", leadSchema);
