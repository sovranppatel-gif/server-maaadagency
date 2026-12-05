import { Router } from "express";
import { downloadReport } from "../controllers/report.controller.js";
import { authorize, protect } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { reportSchemas } from "../validators/index.js";

const router = Router();

router.use(protect, authorize("MASTER_ADMIN"));
router.get(
  "/:reportType",
  validate({ params: reportSchemas.params, query: reportSchemas.query }),
  downloadReport
);

export default router;
