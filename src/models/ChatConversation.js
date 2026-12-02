import mongoose from "mongoose";
import { toJSONPlugin } from "./plugins.js";

const chatConversationSchema = new mongoose.Schema(
  {
    roomKey: { type: String, required: true, unique: true, index: true },
    type: { type: String, enum: ["DIRECT", "LEAD", "WORK"], required: true, index: true },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    leadId: { type: mongoose.Schema.Types.ObjectId, ref: "Lead", index: true },
    leadCode: { type: String, default: "" },
    workId: { type: mongoose.Schema.Types.ObjectId, ref: "Work", index: true },
    workCode: { type: String, default: "" },
    participantUserIds: { type: [mongoose.Schema.Types.ObjectId], ref: "User", default: [], index: true },
    participantUids: { type: [String], default: [], index: true },
    participantSummary: {
      type: [
        new mongoose.Schema(
          {
            userId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
            uid: String,
            name: String,
            role: String,
            employeeRole: String,
          },
          { _id: false }
        ),
      ],
      default: [],
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    lastMessageAt: Date,
    lastMessagePreview: { type: String, default: "" },
    unreadCounts: { type: Map, of: Number, default: {} },
    isActive: { type: Boolean, default: true, index: true },
  },
  { timestamps: true }
);

chatConversationSchema.plugin(toJSONPlugin);

export const ChatConversation = mongoose.model("ChatConversation", chatConversationSchema);
