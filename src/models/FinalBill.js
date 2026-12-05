import mongoose from "mongoose";
import { toJSONPlugin, codePlugin } from "./plugins.js";

export const BILL_STATUSES = [
  "DRAFT",
  "PENDING_APPROVAL",
  "CHANGES_REQUESTED",
  "APPROVED",
  "ISSUED",
  "SENT",
  "CANCELLED",
];

export const TAX_MODES = ["NONE", "CGST_SGST", "IGST"];

const billLineItemSchema = new mongoose.Schema(
  {
    serviceId: { type: mongoose.Schema.Types.ObjectId, ref: "Service" },
    serviceName: { type: String, required: true, trim: true, maxlength: 160 },
    description: { type: String, default: "", trim: true, maxlength: 2000 },
    quantityMilli: { type: Number, required: true, min: 1, max: 1_000_000_000 },
    unit: { type: String, required: true, trim: true, maxlength: 40, default: "Unit" },
    unitRatePaise: { type: Number, required: true, min: 0 },
    discountBps: { type: Number, required: true, min: 0, max: 10_000, default: 0 },
    taxRateBps: { type: Number, required: true, min: 0, max: 10_000, default: 0 },
    subtotalPaise: { type: Number, required: true, min: 0 },
    discountPaise: { type: Number, required: true, min: 0 },
    taxPaise: { type: Number, required: true, min: 0 },
    totalPaise: { type: Number, required: true, min: 0 },
  },
  { _id: true }
);
billLineItemSchema.plugin(toJSONPlugin);

const billTotalsSchema = new mongoose.Schema(
  {
    subtotalPaise: { type: Number, required: true, min: 0 },
    discountPaise: { type: Number, required: true, min: 0 },
    taxPaise: { type: Number, required: true, min: 0 },
    cgstPaise: { type: Number, default: 0, min: 0 },
    sgstPaise: { type: Number, default: 0, min: 0 },
    igstPaise: { type: Number, default: 0, min: 0 },
    grandTotalPaise: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const billVersionSnapshotSchema = new mongoose.Schema(
  {
    version: { type: Number, required: true },
    status: { type: String, required: true },
    invoiceNumber: { type: String, default: "" },
    issueDate: Date,
    servicePeriod: { type: String, default: "" },
    paymentTerms: { type: String, default: "" },
    taxMode: { type: String, enum: TAX_MODES, default: "CGST_SGST" },
    agencyDetails: { type: mongoose.Schema.Types.Mixed, default: {} },
    customerDetails: { type: mongoose.Schema.Types.Mixed, default: {} },
    lineItems: { type: [billLineItemSchema], default: [] },
    totals: { type: billTotalsSchema, required: true },
    verifiedPaidPaise: { type: Number, default: 0 },
    outstandingBalancePaise: { type: Number, default: 0 },
    paymentReferences: { type: [mongoose.Schema.Types.Mixed], default: [] },
    approvedByName: { type: String, default: "" },
    approvedAt: Date,
    issuedByName: { type: String, default: "" },
    issuedAt: Date,
    snapshottedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const creditNoteSchema = new mongoose.Schema(
  {
    noteNumber: { type: String, required: true },
    amountPaise: { type: Number, required: true, min: 1 },
    reason: { type: String, required: true, trim: true, maxlength: 1000 },
    issuedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    issuedByName: { type: String, default: "" },
    issuedAt: { type: Date, default: Date.now },
    idempotencyKey: { type: String, default: "" },
  },
  { _id: true }
);
creditNoteSchema.plugin(toJSONPlugin);

const billHistorySchema = new mongoose.Schema(
  {
    action: { type: String, required: true },
    fromStatus: String,
    toStatus: String,
    actorId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    actorName: { type: String, default: "" },
    actorRole: String,
    note: { type: String, default: "" },
    idempotencyKey: { type: String, default: "" },
    timestamp: { type: Date, default: Date.now },
  },
  { _id: true }
);
billHistorySchema.plugin(toJSONPlugin);

const finalBillSchema = new mongoose.Schema(
  {
    workId: { type: mongoose.Schema.Types.ObjectId, ref: "Work", required: true },
    workCode: { type: String, trim: true, default: "" },
    quotationId: { type: mongoose.Schema.Types.ObjectId, ref: "Quotation" },
    quotationNumber: { type: String, trim: true, default: "" },
    quotationVersion: Number,
    clientId: { type: mongoose.Schema.Types.ObjectId, ref: "Client", required: true, index: true },
    clientName: { type: String, required: true, trim: true },
    salesEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", index: true },
    executionEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", index: true },

    invoiceNumber: { type: String, trim: true },
    issueDate: { type: Date, default: Date.now },
    servicePeriod: { type: String, trim: true, default: "" },
    paymentTerms: { type: String, trim: true, default: "" },
    notes: { type: String, trim: true, default: "" },
    taxMode: { type: String, enum: TAX_MODES, default: "CGST_SGST" },

    agencyDetails: {
      agencyName: { type: String, default: "" },
      legalName: { type: String, default: "" },
      registeredAddress: { type: String, default: "" },
      gstin: { type: String, default: "" },
      stateCode: { type: String, default: "" },
      billingEmail: { type: String, default: "" },
      billingPhone: { type: String, default: "" },
      logoAssetId: { type: mongoose.Schema.Types.ObjectId, ref: "FileAsset" },
    },
    customerDetails: {
      name: { type: String, required: true },
      company: { type: String, default: "" },
      billingAddress: { type: String, default: "" },
      gstin: { type: String, default: "" },
      email: { type: String, default: "" },
      phone: { type: String, default: "" },
    },

    lineItems: { type: [billLineItemSchema], default: [] },
    totals: { type: billTotalsSchema, required: true },

    verifiedPaidPaise: { type: Number, default: 0, min: 0 },
    outstandingBalancePaise: { type: Number, default: 0, min: 0 },
    paymentStatusLabel: {
      type: String,
      enum: ["UNPAID", "PARTIALLY_PAID", "FULLY_PAID"],
      default: "UNPAID",
    },
    paymentReferences: {
      type: [
        new mongoose.Schema(
          {
            paymentCode: String,
            method: String,
            referenceId: String,
            amountPaise: Number,
            paymentDate: Date,
          },
          { _id: false }
        ),
      ],
      default: [],
    },

    status: { type: String, enum: BILL_STATUSES, default: "DRAFT", index: true },
    version: { type: Number, default: 1, min: 1 },
    versions: { type: [billVersionSnapshotSchema], default: [] },
    creditNotes: { type: [creditNoteSchema], default: [] },

    changeRequestNote: { type: String, default: "" },
    submittedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    submittedByName: { type: String, default: "" },
    submittedAt: Date,
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    approvedByName: { type: String, default: "" },
    approvedAt: Date,
    issuedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    issuedByName: { type: String, default: "" },
    issuedAt: Date,
    adminAuthorizeSend: { type: Boolean, default: false },
    sentBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    sentByName: { type: String, default: "" },
    sentAt: Date,
    sentRecipientEmail: { type: String, default: "" },
    history: { type: [billHistorySchema], default: [] },
  },
  { timestamps: true }
);

finalBillSchema.plugin(toJSONPlugin);
finalBillSchema.plugin(codePlugin, { prefix: "BILL", counter: "final_bill", pad: 4 });
finalBillSchema.index({ invoiceNumber: 1 }, { unique: true, sparse: true });
finalBillSchema.index(
  { workId: 1 },
  { unique: true, partialFilterExpression: { status: { $ne: "CANCELLED" } } }
);

export const FinalBill = mongoose.model("FinalBill", finalBillSchema);
