import mongoose from "mongoose";
import { toJSONPlugin } from "./plugins.js";

const deviceTokenSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    role: { type: String, enum: ["MASTER_ADMIN", "ADMIN", "EMPLOYEE"], required: true },
    employeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", index: true },
    token: { type: String, required: true, unique: true, trim: true, maxlength: 512 },
    platform: { type: String, enum: ["WEB", "ANDROID", "IOS"], default: "WEB" },
    deviceLabel: { type: String, trim: true, maxlength: 120, default: "Browser" },
    userAgent: { type: String, trim: true, maxlength: 300, default: "" },
    isActive: { type: Boolean, default: true, index: true },
    lastSeenAt: { type: Date, default: Date.now },
    invalidatedAt: Date,
  },
  { timestamps: true }
);

deviceTokenSchema.plugin(toJSONPlugin);
deviceTokenSchema.index({ userId: 1, isActive: 1 });

export const DeviceToken = mongoose.model("DeviceToken", deviceTokenSchema);
