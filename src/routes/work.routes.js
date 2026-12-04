import { Router } from "express";
import * as ctrl from "../controllers/work.controller.js";
import { protect, authorize } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import {
  idParam,
  workChecklistItemParam,
  workDeadlineExtensionParam,
  workSchemas,
} from "../validators/index.js";

const router = Router();

router.use(protect);

router.get("/", validate({ query: workSchemas.list }), ctrl.listWorks);
router.get("/stats", ctrl.workStats);
router.get("/:id", validate({ params: idParam }), ctrl.getWork);

router.post("/", authorize("ADMIN"), validate({ body: workSchemas.create }), ctrl.createWork);
router.patch("/:id", authorize("ADMIN"), validate({ params: idParam, body: workSchemas.update }), ctrl.updateWork);
router.post("/:id/assign", authorize("ADMIN"), validate({ params: idParam, body: workSchemas.assign }), ctrl.assignWork);

// Employees drive progress and submission on their own work.
router.patch("/:id/progress", validate({ params: idParam, body: workSchemas.progress }), ctrl.updateProgress);
router.post("/:id/submit", validate({ params: idParam, body: workSchemas.submit }), ctrl.submitWork);

router.put("/:id/checklist", authorize("ADMIN"), validate({ params: idParam, body: workSchemas.checklistReplace }), ctrl.replaceChecklist);
router.patch("/:id/checklist/:itemId", validate({ params: workChecklistItemParam, body: workSchemas.checklistToggle }), ctrl.toggleChecklistItem);
router.post("/:id/blocker", validate({ params: idParam, body: workSchemas.blocker }), ctrl.reportBlocker);
router.post("/:id/blocker/resolve", authorize("ADMIN"), validate({ params: idParam, body: workSchemas.resolveBlocker }), ctrl.resolveBlocker);
router.post("/:id/deadline-extension", validate({ params: idParam, body: workSchemas.extensionRequest }), ctrl.requestDeadlineExtension);
router.post("/:id/deadline-extension/:requestId", authorize("ADMIN"), validate({ params: workDeadlineExtensionParam, body: workSchemas.extensionDecision }), ctrl.reviewDeadlineExtension);
router.post("/:id/submissions", validate({ params: idParam, body: workSchemas.submission }), ctrl.submitVersion);
router.post("/:id/submissions/review", authorize("ADMIN"), validate({ params: idParam, body: workSchemas.reviewSubmission }), ctrl.reviewSubmission);

// Review decisions are admin-only.
router.post("/:id/approve", authorize("ADMIN"), validate({ params: idParam }), ctrl.approveWork);
router.post("/:id/request-changes", authorize("ADMIN"), validate({ params: idParam, body: workSchemas.revision }), ctrl.requestChanges);
router.post("/:id/complete", authorize("ADMIN"), validate({ params: idParam }), ctrl.completeWork);
router.delete("/:id", authorize("ADMIN"), validate({ params: idParam }), ctrl.deleteWork);

export default router;
