import { Router } from "express";
import * as ctrl from "../controllers/clientFinance.controller.js";
import { authorize, protect } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { clientFinanceSchemas } from "../validators/index.js";

const router = Router();

router.use(protect, authorize("EMPLOYEE"));
router.get("/reminders", ctrl.getFinanceReminders);
router.get("/", validate({ query: clientFinanceSchemas.list }), ctrl.listClientFinanceAccounts);
router.get(
  "/:clientId/statement",
  validate({ params: clientFinanceSchemas.clientParam, query: clientFinanceSchemas.statement }),
  ctrl.downloadClientStatement
);
router.get("/:clientId", validate({ params: clientFinanceSchemas.clientParam }), ctrl.getClientFinanceAccount);

export default router;
