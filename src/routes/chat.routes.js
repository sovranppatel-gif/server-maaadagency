import { Router } from "express";
import * as ctrl from "../controllers/chat.controller.js";
import { protect } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { chatSchemas } from "../validators/index.js";

const router = Router();

router.use(protect);

router.get("/conversations", ctrl.listChatConversations);
router.post("/conversations", validate({ body: chatSchemas.createConversation }), ctrl.createOrOpenConversation);
router.get("/conversations/:id/messages", ctrl.listChatMessages);
router.post("/conversations/:id/messages", validate({ body: chatSchemas.sendMessage }), ctrl.sendChatMessage);
router.post("/conversations/:id/read", ctrl.markChatConversationRead);

export default router;
