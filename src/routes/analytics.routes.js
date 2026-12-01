import { Router } from "express";
import * as ctrl from "../controllers/analytics.controller.js";
import { protect, authorize } from "../middleware/auth.js";

const router = Router();

router.use(protect);

router.get("/employee-dashboard", authorize("EMPLOYEE"), ctrl.employeeDashboardSummary);

router.get("/dashboard", authorize("ADMIN"), ctrl.dashboardSummary);
router.get("/whatsapp", authorize("ADMIN"), ctrl.whatsappAnalytics);
router.get("/", authorize("ADMIN"), ctrl.analytics);

export default router;
