import { Router } from "express";
import * as ctrl from "../controllers/receipt.controller.js";
import { authorize, protect } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { receiptSchemas } from "../validators/index.js";

const router = Router();

router.use(protect, authorize("MASTER_ADMIN"));
router.get("/eligible", validate({ query: receiptSchemas.list }), ctrl.listEligibleTransactions);
router.get("/", validate({ query: receiptSchemas.list }), ctrl.listReceipts);
router.post(
  "/:paymentId/:transactionId/issue",
  validate({ params: receiptSchemas.transactionParams }),
  ctrl.createReceipt
);
router.get("/:id/pdf", validate({ params: receiptSchemas.idParam }), ctrl.getReceiptPdf);
router.get("/:id", validate({ params: receiptSchemas.idParam }), ctrl.getReceipt);

export default router;
