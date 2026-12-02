import mongoose from "mongoose";

const otpVerificationSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    email: { type: String, required: true, lowercase: true, trim: true, index: true },
    purpose: { type: String, enum: ["PASSWORD_RESET"], default: "PASSWORD_RESET" },
    otpHash: { type: String, required: true, select: false },
    attempts: { type: Number, default: 0, min: 0 },
    maxAttempts: { type: Number, default: 5, min: 1 },
    expiresAt: { type: Date, required: true },
    usedAt: Date,
    resetTokenHash: { type: String, select: false },
    resetTokenExpiresAt: Date,
    resetTokenUsedAt: Date,
    requestedIp: { type: String, default: "" },
  },
  { timestamps: true }
);

otpVerificationSchema.index({ email: 1, purpose: 1, createdAt: -1 });
otpVerificationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 86400 });

export const OtpVerification = mongoose.model("OtpVerification", otpVerificationSchema);
