import { Router } from "express";
import * as ctrl from "../controllers/payment.controller.js";
import { authorize, protect } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { paymentSchemas, workIdParam } from "../validators/index.js";
import { upload } from "../middleware/upload.js";

const router = Router();

router.post("/webhook", ctrl.handlePaymentWebhook);

router.use(protect);

// Scoped read/submit routes (Employees restricted server-side to authorized works)
router.get("/", validate({ query: paymentSchemas.list }), ctrl.listPayments);
router.get("/summary", ctrl.paymentSummary);
router.get("/dashboard", authorize("MASTER_ADMIN"), validate({ query: paymentSchemas.dashboard }), ctrl.getPaymentDashboardData);
router.get("/pending-transactions", authorize("MASTER_ADMIN"), validate({ query: paymentSchemas.list }), ctrl.listPendingTransactions);
router.get("/work/:workId", ctrl.getWorkPaymentLedger);
router.post("/work/:workId/transactions", validate({ body: paymentSchemas.recordTransaction }), ctrl.recordPaymentTransaction);
router.post(
  "/work/:workId/proofs",
  validate({ params: workIdParam }),
  ctrl.authorizePaymentProofUpload,
  upload.single("proof"),
  ctrl.uploadPaymentProof
);
router.get("/promises", ctrl.listPaymentPromises);
router.post("/promises", validate({ body: paymentSchemas.createPromise }), ctrl.createPaymentPromise);
router.post("/:id/transactions", validate({ body: paymentSchemas.recordTransaction }), ctrl.recordPaymentTransaction);
router.post("/:id/request-reminder", validate({ body: paymentSchemas.requestReminder }), ctrl.requestPaymentReminder);

// Master Admin only controls (verify/reject/edit milestones/review promises)
router.use(authorize("MASTER_ADMIN"));
router.post("/", validate({ body: paymentSchemas.create }), ctrl.createPaymentRecord);
router.patch("/:id", validate({ body: paymentSchemas.update }), ctrl.updatePaymentRecord);
router.patch("/:id/milestone", validate({ body: paymentSchemas.updateMilestone }), ctrl.updatePaymentMilestone);
router.post("/:id/transactions/:txId/verify", validate({ body: paymentSchemas.verifyTransaction }), ctrl.verifyPaymentTransaction);
router.post("/:id/transactions/:txId/reverse", validate({ body: paymentSchemas.reverseTransaction }), ctrl.reversePaymentTransaction);
router.patch("/promises/:promiseId", validate({ body: paymentSchemas.updatePromise }), ctrl.updatePaymentPromise);

export default router;
