import { Router } from "express";
import mongoose from "mongoose";

import authRoutes from "./auth.routes.js";
import leadRoutes from "./lead.routes.js";
import workRoutes from "./work.routes.js";
import employeeRoutes from "./employee.routes.js";
import clientRoutes from "./client.routes.js";
import projectRoutes from "./project.routes.js";
import serviceRoutes from "./service.routes.js";
import notificationRoutes from "./notification.routes.js";
import fileRoutes from "./file.routes.js";
import whatsappRoutes from "./whatsapp.routes.js";
import analyticsRoutes from "./analytics.routes.js";
import settingsRoutes from "./settings.routes.js";
import followUpRoutes from "./followUp.routes.js";
import quotationRoutes from "./quotation.routes.js";
import visitRoutes from "./visit.routes.js";
import communicationRoutes from "./communication.routes.js";
import paymentRoutes from "./payment.routes.js";
import chatRoutes from "./chat.routes.js";
import finalBillRoutes from "./finalBill.routes.js";
import receiptRoutes from "./receipt.routes.js";
import clientFinanceRoutes from "./clientFinance.routes.js";
import reportRoutes from "./report.routes.js";

const router = Router();

router.get("/health", (_req, res) => {
  const mongoReady = mongoose.connection.readyState === 1;
  res.status(mongoReady ? 200 : 503).json({
    ok: mongoReady,
    mongoReady,
    readyState: mongoose.connection.readyState,
  });
});

router.use("/auth", authRoutes);
router.use("/leads", leadRoutes);
router.use("/follow-ups", followUpRoutes);
router.use("/visits", visitRoutes);
router.use("/quotations", quotationRoutes);
router.use("/works", workRoutes);
router.use("/employees", employeeRoutes);
router.use("/clients", clientRoutes);
router.use("/projects", projectRoutes);
router.use("/services", serviceRoutes);
router.use("/notifications", notificationRoutes);
router.use("/files", fileRoutes);
router.use("/whatsapp", whatsappRoutes);
router.use("/analytics", analyticsRoutes);
router.use("/settings", settingsRoutes);
router.use("/communications", communicationRoutes);
router.use("/payments", paymentRoutes);
router.use("/chat", chatRoutes);
router.use("/bills", finalBillRoutes);
router.use("/receipts", receiptRoutes);
router.use("/client-finances", clientFinanceRoutes);
router.use("/reports", reportRoutes);

export default router;
