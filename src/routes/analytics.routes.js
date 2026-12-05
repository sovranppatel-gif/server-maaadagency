import { Router } from "express";
import * as ctrl from "../controllers/analytics.controller.js";
import { protect, authorize } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { analyticsSchemas } from "../validators/index.js";

const router = Router();

router.use(protect);

router.get("/employee-dashboard", authorize("EMPLOYEE"), ctrl.employeeDashboardSummary);

router.get("/dashboard", authorize("ADMIN"), validate({ query: analyticsSchemas.dashboard }), ctrl.dashboardSummary);
router.get("/whatsapp", authorize("ADMIN"), ctrl.whatsappAnalytics);
router.get("/", authorize("ADMIN"), validate({ query: analyticsSchemas.query }), ctrl.analytics);

export default router;
