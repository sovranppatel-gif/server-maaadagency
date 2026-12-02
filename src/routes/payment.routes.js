import { Router } from "express";
import * as ctrl from "../controllers/payment.controller.js";
import { authorize, protect } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { paymentSchemas } from "../validators/index.js";

const router = Router();

router.post("/webhook", ctrl.handlePaymentWebhook);

router.use(protect);

router.get("/", validate({ query: paymentSchemas.list }), ctrl.listPayments);
router.get("/summary", ctrl.paymentSummary);
router.post("/:id/request-reminder", validate({ body: paymentSchemas.requestReminder }), ctrl.requestPaymentReminder);

router.use(authorize("MASTER_ADMIN"));
router.post("/", validate({ body: paymentSchemas.create }), ctrl.createPaymentRecord);
router.patch("/:id", validate({ body: paymentSchemas.update }), ctrl.updatePaymentRecord);

export default router;
