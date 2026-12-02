import mongoose from "mongoose";
import { toJSONPlugin } from "./plugins.js";

const chatMessageSchema = new mongoose.Schema(
  {
    conversationId: { type: mongoose.Schema.Types.ObjectId, ref: "ChatConversation", required: true, index: true },
    roomKey: { type: String, required: true, index: true },
    senderUserId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    senderUid: { type: String, required: true },
    senderName: { type: String, required: true },
    senderRole: { type: String, required: true },
    body: { type: String, required: true, trim: true, maxlength: 4000 },
    readByUids: { type: [String], default: [] },
    clientMessageId: { type: String, default: "" },
  },
  { timestamps: true }
);

chatMessageSchema.plugin(toJSONPlugin);
chatMessageSchema.index({ conversationId: 1, createdAt: -1 });
chatMessageSchema.index({ conversationId: 1, clientMessageId: 1 }, { sparse: true });

export const ChatMessage = mongoose.model("ChatMessage", chatMessageSchema);
