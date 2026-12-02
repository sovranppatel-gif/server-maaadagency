import { Router } from "express";
import * as ctrl from "../controllers/communication.controller.js";
import { authorize, protect } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { communicationSchemas } from "../validators/index.js";

const router = Router();

// Webhook & Vercel Cron entry points (authenticated via dedicated secrets/signatures)
router.post("/cron/run", ctrl.runCommunicationsCron);
router.post("/webhooks/email", ctrl.handleEmailWebhook);

router.use(protect);

// Status & authorized email history (Master Admin & Employees scoped)
router.get("/status", ctrl.getCommunicationStatus);
router.get("/emails", validate({ query: communicationSchemas.listEmails }), ctrl.listEmailJobs);

// Quotation & Work customer email actions (Master Admin & authorized Employees)
router.post(
  "/quotations/:id/send-email",
  validate({ body: communicationSchemas.sendQuotationEmail }),
  ctrl.sendQuotationViaEmail
);
router.post(
  "/works/:id/notify-customer",
  validate({ body: communicationSchemas.notifyWorkCustomer }),
  ctrl.notifyWorkCustomer
);

// Master Admin only management endpoints
router.use(authorize("MASTER_ADMIN"));

router.get("/settings", ctrl.getAdminCommunicationSettings);
router.patch("/settings", validate({ body: communicationSchemas.updateSettings }), ctrl.updateAdminCommunicationSettings);
router.post("/test-email", validate({ body: communicationSchemas.testEmail }), ctrl.sendTestEmail);
router.post("/cron/trigger", ctrl.triggerCommunicationsCronAdmin);

router.get("/templates", ctrl.listEmailTemplates);
router.patch("/templates/:key", validate({ body: communicationSchemas.updateTemplate }), ctrl.updateEmailTemplate);
router.post("/templates/:key/reset", ctrl.resetEmailTemplate);
router.post("/templates/:key/preview", validate({ body: communicationSchemas.previewTemplate }), ctrl.previewEmailTemplate);

router.post("/emails/:id/approve", ctrl.approveEmailJob);
router.post("/emails/:id/cancel", ctrl.cancelEmailJob);
router.post("/emails/:id/retry", ctrl.retryEmailJob);

router.get("/suppressions", ctrl.getEmailSuppressions);
router.post("/suppressions", validate({ body: communicationSchemas.addSuppression }), ctrl.createEmailSuppression);
router.delete("/suppressions/:email", ctrl.deleteEmailSuppression);

export default router;
