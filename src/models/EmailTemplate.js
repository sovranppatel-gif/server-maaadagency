import mongoose from "mongoose";
import { toJSONPlugin } from "./plugins.js";

export const EMAIL_TEMPLATE_KEYS = [
  "PASSWORD_RESET_OTP",
  "QUOTATION_READY",
  "QUOTATION_REMINDER",
  "WORK_ORDER_STARTED",
  "PROJECT_PROGRESS_UPDATE",
  "WORK_MILESTONE_COMPLETED",
  "WORK_COMPLETION",
  "ADVANCE_PAYMENT_REQUEST",
  "PAYMENT_RECEIVED",
  "PAYMENT_DUE_REMINDER",
  "OVERDUE_PAYMENT",
  "FINAL_PAYMENT_CONFIRMATION",
  "FINAL_BILL_ISSUED",
];

export const EMAIL_TEMPLATE_CATEGORIES = ["SECURITY", "QUOTATION", "WORK", "PAYMENT"];

const emailTemplateSchema = new mongoose.Schema(
  {
    key: { type: String, enum: EMAIL_TEMPLATE_KEYS, required: true, unique: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 160 },
    category: { type: String, enum: EMAIL_TEMPLATE_CATEGORIES, required: true, index: true },
    subject: { type: String, required: true, trim: true, maxlength: 300 },
    htmlBody: { type: String, required: true, maxlength: 30000 },
    textBody: { type: String, required: true, maxlength: 15000 },
    allowedVariables: { type: [String], default: [] },
    active: { type: Boolean, default: true },
    version: { type: Number, default: 1, min: 1 },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    updatedByName: { type: String, default: "" },
  },
  { timestamps: true }
);

emailTemplateSchema.plugin(toJSONPlugin);

export const EmailTemplate = mongoose.model("EmailTemplate", emailTemplateSchema);
