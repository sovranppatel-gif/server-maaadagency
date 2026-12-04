import mongoose from "mongoose";
import { toJSONPlugin, codePlugin } from "./plugins.js";
import {
  activitySchema,
  attachmentSchema,
  employeeReportSchema,
  revisionSchema,
  PRIORITIES,
  WORK_STATUSES,
} from "./common.js";

const workSchema = new mongoose.Schema(
  {
    leadId: { type: mongoose.Schema.Types.ObjectId, ref: "Lead", index: true },
    quotationId: { type: mongoose.Schema.Types.ObjectId, ref: "Quotation", index: true },
    quotationNumber: { type: String, trim: true },
    quotationVersion: { type: Number, min: 1 },
    acceptedAmountPaise: { type: Number, min: 0 },
    manualContractAmountPaise: { type: Number, min: 1, max: Number.MAX_SAFE_INTEGER },
    manualContractApprovedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    manualContractApprovedAt: Date,
    manualContractApprovedByName: { type: String, default: "" },
    financialScheduledPaise: { type: Number, min: 0, max: Number.MAX_SAFE_INTEGER },
    financialScheduleRevision: { type: Number, default: 0, min: 0 },
    salesEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", index: true },
    clientId: { type: mongoose.Schema.Types.ObjectId, ref: "Client", required: true, index: true },
    clientName: { type: String, required: true },
    employeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", index: true },
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: "Project" },
    teamDepartment: { type: String, trim: true, maxlength: 120 },
    assignedByName: { type: String, default: "" },
    assignedAt: Date,
    completedAt: Date,
    completedByName: { type: String, default: "" },

    title: { type: String, required: true, trim: true },
    description: { type: String, default: "" },
    scope: { type: String, default: "", maxlength: 5000 },
    deliverables: { type: String, default: "", maxlength: 5000 },
    service: { type: String, required: true },
    priority: { type: String, enum: PRIORITIES, default: "MEDIUM", index: true },
    startDate: { type: Date },
    deadline: { type: Date, required: true },
    status: { type: String, enum: WORK_STATUSES, default: "UNASSIGNED", index: true },
    progress: { type: Number, default: 0, min: 0, max: 100 },
    progressNote: { type: String, default: "", maxlength: 2000 },
    progressUpdatedAt: Date,
    progressUpdatedByName: { type: String },
    progressHistory: {
      type: [
        new mongoose.Schema(
          {
            previousProgress: { type: Number, required: true, min: 0, max: 100 },
            newProgress: { type: Number, required: true, min: 0, max: 100 },
            completedWork: { type: String, trim: true, maxlength: 2000, default: "" },
            nextPlannedActivity: { type: String, trim: true, maxlength: 1000, default: "" },
            note: { type: String, trim: true, maxlength: 2000, default: "" },
            supportingReference: { type: String, trim: true, maxlength: 500, default: "" },
            updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
            updatedByName: { type: String, default: "" },
            employeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee" },
            idempotencyKey: { type: String, trim: true, default: "" },
            updatedAt: { type: Date, default: Date.now },
          },
          { _id: true }
        ).plugin(toJSONPlugin),
      ],
      default: undefined,
    },
    blockedReason: { type: String, default: "", maxlength: 1000 },

    checklist: {
      type: [
        new mongoose.Schema({
          title: { type: String, required: true, trim: true, maxlength: 200 },
          description: { type: String, trim: true, maxlength: 1000, default: "" },
          required: { type: Boolean, default: false },
          completed: { type: Boolean, default: false },
          completedByName: { type: String, default: "" },
          completedAt: Date,
          displayOrder: { type: Number, default: 0, min: 0 },
        }, { _id: true }).plugin(toJSONPlugin),
      ],
      default: [],
    },
    checklistProgressEnabled: { type: Boolean, default: false },
    blocker: {
      category: { type: String, trim: true, maxlength: 120, default: "" },
      description: { type: String, trim: true, maxlength: 2000, default: "" },
      expectedResolutionDate: Date,
      supportingReference: { type: String, trim: true, maxlength: 500, default: "" },
      reportedByName: { type: String, default: "" },
      reportedAt: Date,
      status: { type: String, enum: ["ACTIVE", "RESOLVED"] },
      resolutionNote: { type: String, trim: true, maxlength: 2000, default: "" },
      resolvedByName: { type: String, default: "" },
      resolvedAt: Date,
    },
    deadlineExtensions: {
      type: [
        new mongoose.Schema({
          currentDeadline: { type: Date, required: true },
          requestedDeadline: { type: Date, required: true },
          reason: { type: String, required: true, trim: true, maxlength: 2000 },
          supportingNote: { type: String, trim: true, maxlength: 2000, default: "" },
          status: { type: String, enum: ["PENDING", "APPROVED", "REJECTED"], default: "PENDING" },
          requestedByName: { type: String, default: "" },
          requestedAt: { type: Date, default: Date.now },
          reviewedByName: { type: String, default: "" },
          reviewedAt: Date,
          reviewNote: { type: String, trim: true, maxlength: 2000, default: "" },
        }, { _id: true }).plugin(toJSONPlugin),
      ],
      default: [],
    },
    submissions: {
      type: [
        new mongoose.Schema({
          version: { type: Number, required: true, min: 1 },
          summary: { type: String, required: true, trim: true, maxlength: 5000 },
          completedDeliverables: { type: String, trim: true, maxlength: 5000, default: "" },
          remarks: { type: String, trim: true, maxlength: 3000, default: "" },
          externalLinks: { type: [{ label: String, url: String }], default: [] },
          files: { type: [attachmentSchema], default: [] },
          checklistSnapshot: { type: [mongoose.Schema.Types.Mixed], default: [] },
          progressSnapshot: { type: Number, min: 0, max: 100, default: 0 },
          submittedByName: { type: String, default: "" },
          submittedAt: { type: Date, default: Date.now },
          reviewStatus: { type: String, enum: ["SUBMITTED", "CHANGES_REQUESTED", "APPROVED"], default: "SUBMITTED" },
          feedback: { type: String, trim: true, maxlength: 3000, default: "" },
          reviewedByName: { type: String, default: "" },
          reviewedAt: Date,
        }, { _id: true }).plugin(toJSONPlugin),
      ],
      default: [],
    },

    attachments: { type: [attachmentSchema], default: [] },
    employeeReport: employeeReportSchema,
    revisionHistory: { type: [revisionSchema], default: [] },
    activity: { type: [activitySchema], default: [] },
  },
  { timestamps: true }
);

workSchema.plugin(toJSONPlugin);
workSchema.plugin(codePlugin, { prefix: "WK", counter: "work" });

workSchema.index({ title: "text", clientName: "text" });
workSchema.index({ status: 1, updatedAt: -1 });
workSchema.index(
  { quotationId: 1, quotationVersion: 1 },
  { unique: true, partialFilterExpression: { quotationId: { $type: "objectId" } } }
);

workSchema.methods.log = function log(label, actor, description) {
  this.activity.push({ label, actor, description, timestamp: new Date() });
  return this;
};

/**
 * Allowed status transitions. The review workflow is enforced server-side
 * rather than trusting whatever status the client sends.
 */
export const WORK_TRANSITIONS = {
  UNASSIGNED: ["ASSIGNED"],
  ASSIGNED: ["IN_PROGRESS", "UNASSIGNED", "SUBMITTED"],
  IN_PROGRESS: ["SUBMITTED", "ASSIGNED"],
  SUBMITTED: ["APPROVED", "CHANGES_REQUESTED"],
  CHANGES_REQUESTED: ["IN_PROGRESS", "SUBMITTED"],
  APPROVED: ["COMPLETED", "CHANGES_REQUESTED"],
  COMPLETED: [],
};

export const Work = mongoose.model("Work", workSchema);
