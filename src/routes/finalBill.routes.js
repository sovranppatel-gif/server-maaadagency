import { Router } from "express";
import * as ctrl from "../controllers/finalBill.controller.js";
import { authorize, protect } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { finalBillSchemas } from "../validators/index.js";
import { upload } from "../middleware/upload.js";

const router = Router();

router.use(protect);

// Billing config & work-scoped access
router.get("/billing-settings", ctrl.getBillingSettings);
router.patch(
  "/billing-settings",
  authorize("MASTER_ADMIN"),
  validate({ body: finalBillSchemas.agencyBillingSettings }),
  ctrl.updateBillingSettings
);
router.post("/billing-logo", authorize("MASTER_ADMIN"), upload.single("logo"), ctrl.uploadBillingLogo);

router.get("/", authorize("MASTER_ADMIN"), validate({ query: finalBillSchemas.list }), ctrl.listFinalBills);
router.get("/:id", authorize("MASTER_ADMIN"), ctrl.getFinalBill);
router.get("/work/:workId", ctrl.getWorkBill);
router.post("/", validate({ body: finalBillSchemas.upsert }), ctrl.upsertFinalBill);
router.post("/:id/submit", validate({ body: finalBillSchemas.submit }), ctrl.submitFinalBill);
router.get("/:id/pdf", ctrl.getFinalBillPdf);
router.post("/:id/send-email", validate({ body: finalBillSchemas.sendEmail }), ctrl.sendFinalBillEmail);

// Master Admin only bill review & issuance controls
router.use(authorize("MASTER_ADMIN"));
router.post("/:id/approve", validate({ body: finalBillSchemas.review }), ctrl.approveFinalBill);
router.post("/:id/request-changes", validate({ body: finalBillSchemas.review }), ctrl.requestFinalBillChanges);
router.post("/:id/issue", validate({ body: finalBillSchemas.issue }), ctrl.issueFinalBill);
router.post("/:id/credit-note", validate({ body: finalBillSchemas.creditNote }), ctrl.addFinalBillCreditNote);

export default router;
