import mongoose from "mongoose";
import { toJSONPlugin } from "./plugins.js";

const receiptSchema = new mongoose.Schema(
  {
    receiptNumber: { type: String, required: true, unique: true, trim: true },
    paymentRecordId: { type: mongoose.Schema.Types.ObjectId, ref: "PaymentRecord", required: true },
    paymentTransactionId: { type: mongoose.Schema.Types.ObjectId, required: true },
    clientId: { type: mongoose.Schema.Types.ObjectId, ref: "Client", required: true, index: true },
    clientName: { type: String, required: true, trim: true },
    workId: { type: mongoose.Schema.Types.ObjectId, ref: "Work", index: true },
    workCode: { type: String, trim: true, default: "" },
    invoiceId: { type: mongoose.Schema.Types.ObjectId, ref: "FinalBill" },
    invoiceNumber: { type: String, trim: true, default: "" },
    amountPaise: { type: Number, required: true, min: 1 },
    paymentMethod: { type: String, required: true },
    paymentDate: { type: Date, required: true },
    referenceId: { type: String, trim: true, default: "" },
    verifiedByName: { type: String, trim: true, default: "" },
    verifiedAt: { type: Date, required: true },
    agencyDetails: { type: mongoose.Schema.Types.Mixed, default: {} },
    issuedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    issuedByName: { type: String, required: true, trim: true },
    issuedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

receiptSchema.plugin(toJSONPlugin);
receiptSchema.index({ paymentRecordId: 1, paymentTransactionId: 1 }, { unique: true });
receiptSchema.index({ clientId: 1, issuedAt: -1 });

export const PaymentReceipt = mongoose.model("PaymentReceipt", receiptSchema);
