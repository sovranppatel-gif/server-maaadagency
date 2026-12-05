import mongoose from "mongoose";
import { Work, WORK_TRANSITIONS } from "../models/Work.js";
import { Lead } from "../models/Lead.js";
import { Client } from "../models/Client.js";
import { Employee } from "../models/Employee.js";
import { Project } from "../models/Project.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess, sendCreated } from "../utils/apiResponse.js";
import { buildMeta, byIdOrCode, escapeRegex, getPagination, getSort, isObjectId } from "../utils/query.js";
import { q } from "../middleware/validate.js";
import { recalcEmployeeStats } from "../services/stats.service.js";
import { notifyEmployee, notifyWork } from "../services/notification.service.js";
import { emitEvent } from "../config/socket.js";
import { enqueueEmailJob } from "../services/emailQueue.service.js";
import { upsertWorkConversation } from "../services/firebaseChat.service.js";
import { FileAsset } from "../models/FileAsset.js";
import { getWorkFinancialContext } from "../services/paymentSchedule.service.js";

async function dispatchWorkAutomationEmail({ work, templateKey, assigneeName = "", customMessage = "", idempotencyKey }) {
  try {
    if (!work?.clientId) return;
    const client = await Client.findById(work.clientId).select("email name").lean();
    if (!client?.email) return;

    const resolvedAssignee = assigneeName
      || (work.employeeId ? (await Employee.findById(work.employeeId).select("name").lean())?.name : "")
      || "MAAAD Execution Team";

    await enqueueEmailJob({
      templateKey,
      recipientEmail: client.email,
      recipientName: work.clientName || client.name || "",
      variables: {
        clientName: work.clientName || client.name || "Client",
        workCode: work.code || "",
        workTitle: work.title || "",
        service: work.service || "",
        assigneeName: resolvedAssignee,
        deadline: work.deadline ? new Date(work.deadline).toLocaleDateString("en-IN") : "TBD",
        status: work.status || "",
        progress: String(work.progress ?? 0),
        progressNote: customMessage || work.progressNote || "Update logged on your work order.",
        customMessage: customMessage || work.progressNote || "",
      },
      category: "WORK",
      relatedModel: "Work",
      relatedId: work._id,
      relatedCode: work.code || "",
      leadId: work.leadId,
      quotationId: work.quotationId,
      workId: work._id,
      clientId: work.clientId,
      idempotencyKey,
      isAutomated: true,
      processImmediately: true,
    });
  } catch {
    // Non-blocking: email automation failures never interrupt Work Order operations.
  }
}

/** Guards the review workflow: only declared transitions are allowed. */
function assertTransition(work, next) {
  const allowed = WORK_TRANSITIONS[work.status] ?? [];
  if (!allowed.includes(next)) {
    throw ApiError.badRequest(`Cannot move work from ${work.status} to ${next}`);
  }
}

function buildFilter(query) {
  const filter = {};
  const {
    search,
    status,
    priority,
    employeeId,
    clientId,
    leadId,
    upcomingOnly,
    deadlineExtensionStatus,
    blockerStatus,
  } = query;

  if (search) {
    const rx = new RegExp(escapeRegex(search), "i");
    filter.$or = [{ title: rx }, { clientName: rx }, { code: rx }, { service: rx }];
  }
  if (status && status !== "All") filter.status = status;
  if (priority && priority !== "All") filter.priority = priority;
  if (clientId) filter.clientId = clientId;
  if (leadId) filter.leadId = isObjectId(leadId) ? leadId : { $in: [] };
  if (deadlineExtensionStatus) filter.deadlineExtensions = { $elemMatch: { status: deadlineExtensionStatus } };
  if (blockerStatus) filter["blocker.status"] = blockerStatus;
  if (upcomingOnly === "true") {
    filter.deadline = { $gte: new Date() };
    filter.status = { $nin: ["APPROVED", "COMPLETED"] };
  }
  if (employeeId && employeeId !== "All") {
    filter.employeeId = employeeId === "unassigned" ? null : employeeId;
  }
  return filter;
}

function resolveEmployeeObjectId(user) {
  const raw = user?.employee?._id ?? user?.employee;
  if (!raw || !isObjectId(raw)) return null;
  return new mongoose.Types.ObjectId(String(raw));
}

function assertEmployeeOwnsWork(user, work) {
  if (user?.role !== "EMPLOYEE") return;
  const employeeId = resolveEmployeeObjectId(user);
  if (!employeeId || String(work.employeeId ?? "") !== String(employeeId)) {
    throw ApiError.notFound("Work not found");
  }
}

/** GET /api/works */
export const listWorks = asyncHandler(async (req, res) => {
  const query = q(req);
  const { page, limit, skip } = getPagination(query);
  const sort = getSort(query, ["updatedAt", "createdAt", "deadline", "priority", "progress"], { updatedAt: -1 });
  const filter = buildFilter(query);
  if (req.user.role === "EMPLOYEE") {
    const employeeId = resolveEmployeeObjectId(req.user);
    if (!employeeId) {
      throw ApiError.forbidden("No active employee profile is linked to this account");
    }
    const isSalesOwnerView = query.leadId && isObjectId(query.leadId)
      ? Boolean(await Lead.exists({ _id: query.leadId, assignedEmployeeId: employeeId }))
      : false;
    if (!isSalesOwnerView) {
      // Execution listing is strictly scoped to canonical Employee._id regardless of any client filter params.
      filter.employeeId = employeeId;
    }
  }

  const [items, total] = await Promise.all([
    Work.find(filter)
      .select(req.user.role === "EMPLOYEE"
      ? "-activity -attachments -revisionHistory -employeeReport -acceptedAmountPaise -manualContractAmountPaise -financialScheduledPaise -financialScheduleRevision"
        : "-activity -attachments -revisionHistory -employeeReport")
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .lean(),
    Work.countDocuments(filter),
  ]);

  return sendSuccess(
    res,
    items.map((doc) => {
      const item = {
        ...doc,
        id: String(doc._id),
        _id: undefined,
        employeeId: doc.employeeId ? String(doc.employeeId) : undefined,
        salesEmployeeId: doc.salesEmployeeId ? String(doc.salesEmployeeId) : undefined,
        leadId: doc.leadId ? String(doc.leadId) : undefined,
        quotationId: doc.quotationId ? String(doc.quotationId) : undefined,
        clientId: doc.clientId ? String(doc.clientId) : undefined,
        projectId: doc.projectId ? String(doc.projectId) : undefined,
      };
      if (req.user.role === "EMPLOYEE") delete item.acceptedAmountPaise;
      return item;
    }),
    { meta: buildMeta({ page, limit, total }) }
  );
});

/** GET /api/works/stats — counts behind the Work Management status tabs. */
export const workStats = asyncHandler(async (req, res) => {
  const employeeId = req.user.role === "EMPLOYEE" ? resolveEmployeeObjectId(req.user) : null;
  if (req.user.role === "EMPLOYEE" && !employeeId) {
    throw ApiError.forbidden("No active employee profile is linked to this account");
  }
  const filter = req.user.role === "EMPLOYEE" ? { employeeId } : {};
  const [grouped, total] = await Promise.all([
    Work.aggregate([{ $match: filter }, { $group: { _id: "$status", count: { $sum: 1 } } }]),
    Work.countDocuments(filter),
  ]);

  const byStatus = Object.fromEntries(grouped.map((g) => [g._id, g.count]));
  return sendSuccess(res, {
    total,
    UNASSIGNED: byStatus.UNASSIGNED ?? 0,
    ASSIGNED: byStatus.ASSIGNED ?? 0,
    IN_PROGRESS: byStatus.IN_PROGRESS ?? 0,
    SUBMITTED: byStatus.SUBMITTED ?? 0,
    CHANGES_REQUESTED: byStatus.CHANGES_REQUESTED ?? 0,
    APPROVED: byStatus.APPROVED ?? 0,
    COMPLETED: byStatus.COMPLETED ?? 0,
  });
});

/** GET /api/works/:id */
export const getWork = asyncHandler(async (req, res) => {
  const work = await Work.findOne(byIdOrCode(req.params.id));
  if (!work) throw ApiError.notFound("Work not found");
  assertEmployeeOwnsWork(req.user, work);
  const [project, lead, client, assignee, salesEmp] = await Promise.all([
    work.projectId ? Project.findById(work.projectId).select("name code").lean() : null,
    work.leadId ? Lead.findById(work.leadId).select("code").lean() : null,
    work.clientId ? Client.findById(work.clientId).select("name company phone phoneDisplay email").lean() : null,
    work.employeeId ? Employee.findById(work.employeeId).select("name role code").lean() : null,
    work.salesEmployeeId ? Employee.findById(work.salesEmployeeId).select("name code").lean() : null,
  ]);
  const result = work.toJSON();
  if (project) {
    result.project = { id: String(project._id), name: project.name, code: project.code };
  }
  if (lead?.code) result.leadCode = lead.code;
  if (client) {
    result.clientDetails = {
      id: String(client._id),
      name: client.name,
      company: client.company || "",
      phone: client.phoneDisplay || client.phone || "",
      email: client.email || "",
    };
  }
  if (assignee) {
    result.assignedEmployeeName = assignee.name;
    result.assignedEmployeeRole = assignee.role;
  }
  if (salesEmp) {
    result.salesEmployeeName = salesEmp.name;
  }
  if (req.user?.role === "EMPLOYEE") {
    delete result.acceptedAmountPaise;
    delete result.manualContractAmountPaise;
    delete result.financialScheduledPaise;
    delete result.financialScheduleRevision;
    const hideAttachmentUrls = (attachments = []) => attachments.map((attachment) => {
      const metadata = { ...attachment };
      delete metadata.url;
      return metadata;
    });
    result.attachments = hideAttachmentUrls(result.attachments);
    if (result.employeeReport) {
      result.employeeReport.files = hideAttachmentUrls(result.employeeReport.files);
      result.employeeReport.screenshots = hideAttachmentUrls(result.employeeReport.screenshots);
    }
    result.revisionHistory = result.revisionHistory.map((revision) => {
      const history = { ...revision };
      delete history.requestedBy;
      return history;
    });
  }
  return sendSuccess(res, result);
});

/** POST /api/works */
export const createWork = asyncHandler(async (req, res) => {
  const { clientId, employeeId, leadId, deadline, startDate, manualContractAmountPaise, ...rest } = req.body;

  const client = await Client.findById(clientId);
  if (!client) throw ApiError.badRequest("Client not found");

  const employee = employeeId ? await Employee.findById(employeeId) : null;
  if (employeeId && (!employee || !employee.isActive)) {
    throw ApiError.badRequest("Employee was not found or is deactivated");
  }

  const lead = leadId ? await Lead.findById(leadId) : null;
  const actor = req.user?.name ?? "Admin";
  const work = new Work({
    ...rest,
    clientId: client._id,
    clientName: client.company || client.name,
    leadId: lead?._id ?? leadId ?? undefined,
    salesEmployeeId: lead?.assignedEmployeeId ?? undefined,
    employeeId: employee?._id,
    manualContractAmountPaise,
    manualContractApprovedBy: manualContractAmountPaise ? req.user._id : undefined,
    manualContractApprovedAt: manualContractAmountPaise ? new Date() : undefined,
    manualContractApprovedByName: manualContractAmountPaise ? actor : "",
    startDate: startDate ? new Date(startDate) : undefined,
    deadline: new Date(deadline),
    status: employee ? "ASSIGNED" : "UNASSIGNED",
    assignedByName: employee ? actor : "",
    assignedAt: employee ? new Date() : undefined,
  });

  work.log("Work Created", actor);
  if (employee) work.log(`Assigned to ${employee.name}`, actor);
  await work.save();

  // Preserve Lead Sales Owner (lead.assignedEmployeeId) independently of execution Work assignment.
  if (lead) {
    lead.log(
      `Work order created (${work.code})`,
      actor,
      employee ? `Execution assigned to ${employee.name}` : undefined
    );
    await lead.save();
  }

  if (employee) {
    await recalcEmployeeStats(employee._id);
    await notifyEmployee(employee._id, {
      title: "New task assigned to you",
      description: work.title,
      href: `/employee/tasks/${work.code}`,
    });
    dispatchWorkAutomationEmail({
      work,
      templateKey: "WORK_ORDER_STARTED",
      assigneeName: employee.name,
      idempotencyKey: `work:${work._id}:started:${employee._id}`,
    });
  }
  upsertWorkConversation(work, req.user?._id).catch(() => {});
  emitEvent("work:new", work.toJSON());

  return sendCreated(res, work.toJSON());
});

/** PATCH /api/works/:id */
export const updateWork = asyncHandler(async (req, res) => {
  const work = await Work.findOne(byIdOrCode(req.params.id));
  if (!work) throw ApiError.notFound("Work not found");

  const { manualContractAmountPaise, ...updates } = req.body;
  if (manualContractAmountPaise !== undefined) {
    if (work.quotationId || Number(work.acceptedAmountPaise || 0) > 0) {
      throw ApiError.conflict("Quotation-linked work must retain its accepted quotation value");
    }
    const financials = await getWorkFinancialContext(work);
    const scheduledPaise = Number.isSafeInteger(work.financialScheduledPaise)
      ? work.financialScheduledPaise
      : financials.totalMilestonesDuePaise;
    if (manualContractAmountPaise < scheduledPaise) {
      throw ApiError.conflict("Approved contract value cannot be lower than scheduled payment milestones");
    }
    const revisionFilter = work.financialScheduleRevision == null
      ? { financialScheduleRevision: { $exists: false } }
      : { financialScheduleRevision: work.financialScheduleRevision };
    const scheduledFilter = work.financialScheduledPaise == null
      ? { financialScheduledPaise: { $exists: false } }
      : { financialScheduledPaise: work.financialScheduledPaise };
    const updatedFinancialWork = await Work.findOneAndUpdate(
      { _id: work._id, $and: [revisionFilter, scheduledFilter] },
      {
        $set: {
          manualContractAmountPaise,
          manualContractApprovedBy: req.user._id,
          manualContractApprovedAt: new Date(),
          manualContractApprovedByName: req.user.name || "Master Admin",
        },
        $inc: { financialScheduleRevision: 1 },
      },
      { new: true, runValidators: true }
    );
    if (!updatedFinancialWork) {
      throw ApiError.conflict("Financial contract changed concurrently; reload and retry");
    }
    work.manualContractAmountPaise = manualContractAmountPaise;
    work.manualContractApprovedBy = req.user._id;
    work.manualContractApprovedAt = new Date();
    work.manualContractApprovedByName = req.user.name || "Master Admin";
  }
  Object.assign(work, updates, updates.deadline ? { deadline: new Date(updates.deadline) } : {});
  work.log("Work updated", req.user?.name ?? "Admin");
  await work.save();

  return sendSuccess(res, work.toJSON());
});

/** POST /api/works/:id/assign */
export const assignWork = asyncHandler(async (req, res) => {
  const [work, employee] = await Promise.all([
    Work.findOne(byIdOrCode(req.params.id)),
    Employee.findById(req.body.employeeId),
  ]);

  if (!work) throw ApiError.notFound("Work not found");
  if (!employee) throw ApiError.badRequest("Employee not found");
  if (!employee.isActive) throw ApiError.badRequest("This employee is deactivated");

  const previousEmployeeId = work.employeeId;
  const assignmentChanged = String(previousEmployeeId ?? "") !== String(employee._id);
  if (!assignmentChanged) return sendSuccess(res, work.toJSON());

  const nextStatus = work.status === "UNASSIGNED" ? "ASSIGNED" : work.status;
  const activityEntry = {
    label: previousEmployeeId ? `Reassigned to ${employee.name}` : `Assigned to ${employee.name}`,
    actor: req.user?.name ?? "Admin",
    timestamp: new Date(),
  };
  const updated = await Work.findOneAndUpdate(
    { _id: work._id, status: work.status },
    {
      $set: {
        employeeId: employee._id,
        status: nextStatus,
        assignedByName: req.user?.name ?? "Admin",
        assignedAt: new Date(),
      },
      $push: { activity: activityEntry },
    },
    { new: true }
  );
  if (!updated) throw ApiError.conflict("Work status changed concurrently; please refresh and retry");

  await Promise.all([
    recalcEmployeeStats(employee._id),
    previousEmployeeId && String(previousEmployeeId) !== String(employee._id)
      ? recalcEmployeeStats(previousEmployeeId)
      : null,
  ]);

  await Promise.all([
    notifyWork("Work assigned", `${updated.title} assigned to ${employee.name}`, `/master-admin/work/${updated.code}`),
    notifyEmployee(employee._id, {
      title: previousEmployeeId ? "Task reassigned to you" : "New task assigned to you",
      description: updated.title,
      href: `/employee/tasks/${updated.code}`,
    }),
    previousEmployeeId
      ? notifyEmployee(previousEmployeeId, {
          title: "Task reassigned",
          description: `${updated.code} was reassigned to ${employee.name}.`,
        })
      : null,
  ]);
  upsertWorkConversation(updated, req.user?._id).catch(() => {});
  if (!previousEmployeeId) {
    dispatchWorkAutomationEmail({
      work: updated,
      templateKey: "WORK_ORDER_STARTED",
      assigneeName: employee.name,
      idempotencyKey: `work:${updated._id}:started:${employee._id}`,
    });
  }
  emitEvent("work:updated", updated.toJSON());

  return sendSuccess(res, updated.toJSON());
});

/** PATCH /api/works/:id/progress */
export const updateProgress = asyncHandler(async (req, res) => {
  if (req.user?.role !== "EMPLOYEE") throw ApiError.forbidden("Only employees can update work progress");
  const work = await Work.findOne(byIdOrCode(req.params.id)).lean();
  if (!work) throw ApiError.notFound("Work not found");
  assertEmployeeOwnsWork(req.user, work);

  if (!["ASSIGNED", "IN_PROGRESS", "CHANGES_REQUESTED"].includes(work.status)) {
    throw ApiError.conflict("Progress cannot be changed while work is under review or complete");
  }

  const idempotencyKey = req.body.idempotencyKey?.trim() || "";
  if (idempotencyKey && (work.progressHistory || []).some((entry) => entry.idempotencyKey === idempotencyKey)) {
    const hydrated = await Work.findById(work._id);
    return sendSuccess(res, hydrated.toJSON());
  }

  const previousProgress = Number(work.progress ?? 0);
  const nextProgress = req.body.progress !== undefined ? Number(req.body.progress) : previousProgress;
  const previousBlockedReason = work.blockedReason;
  const isStarting = work.status !== "IN_PROGRESS" && (
    req.body.start || (
      ["ASSIGNED", "CHANGES_REQUESTED"].includes(work.status) &&
      nextProgress > 0
    )
  );
  if (isStarting && work.status !== "IN_PROGRESS") {
    assertTransition(work, "IN_PROGRESS");
  }

  const actor = req.user?.name ?? "Employee";
  const now = new Date();
  const completedWork = req.body.completedWork ?? "";
  const nextPlannedActivity = req.body.nextPlannedActivity ?? "";
  const noteText = req.body.progressNote !== undefined ? req.body.progressNote : work.progressNote || "";
  const supportingReference = req.body.supportingReference ?? "";

  const setFields = {
    progress: nextProgress,
    progressUpdatedAt: now,
    progressUpdatedByName: actor,
  };
  if (isStarting) setFields.status = "IN_PROGRESS";
  if (req.body.progressNote !== undefined) setFields.progressNote = req.body.progressNote;
  if (req.body.blockedReason !== undefined) setFields.blockedReason = req.body.blockedReason;

  const progressHistoryEntry = {
    previousProgress,
    newProgress: nextProgress,
    completedWork,
    nextPlannedActivity,
    note: req.body.progressNote ?? "",
    supportingReference,
    updatedBy: req.user._id,
    updatedByName: actor,
    employeeId: work.employeeId,
    idempotencyKey,
    updatedAt: now,
  };

  const details = [
    `${previousProgress}% → ${nextProgress}%`,
    completedWork ? `Completed: ${completedWork}` : "",
    nextPlannedActivity ? `Next: ${nextPlannedActivity}` : "",
    noteText && noteText !== completedWork ? noteText : "",
    req.body.blockedReason ? `Blocked: ${req.body.blockedReason}` : "",
    previousBlockedReason && req.body.blockedReason === "" ? "Block cleared" : "",
  ].filter(Boolean);

  const activityEntry = {
    label: isStarting ? "Work Started" : "Progress Updated",
    actor,
    description: details.join(" · "),
    timestamp: now,
  };

  const updated = await Work.findOneAndUpdate(
    { _id: work._id, status: work.status },
    {
      $set: setFields,
      $push: {
        progressHistory: progressHistoryEntry,
        activity: activityEntry,
      },
    },
    { new: true }
  );
  if (!updated) throw ApiError.conflict("Work status changed concurrently; please reload and retry");

  if (updated.employeeId) await recalcEmployeeStats(updated.employeeId);

  await notifyWork(
    "Work progress updated",
    `${actor} updated ${updated.code || updated.title} to ${nextProgress}%`,
    `/master-admin/work/${updated._id}`
  );
  emitEvent("work:updated", updated.toJSON());

  const milestoneHit = [25, 50, 75, 100].includes(nextProgress) && nextProgress !== previousProgress;
  if (milestoneHit) {
    dispatchWorkAutomationEmail({
      work: updated,
      templateKey: "PROJECT_PROGRESS_UPDATE",
      customMessage: `Work progress has reached ${nextProgress}%.`,
      idempotencyKey: `work:${updated._id}:progress:${nextProgress}:${updated.status}`,
    });
  }
  return sendSuccess(res, updated.toJSON());
});

/** POST /api/works/:id/submit — employee hands work back for review without forcing 100% progress. */
export const submitWork = asyncHandler(async (req, res) => {
  if (req.user?.role !== "EMPLOYEE") throw ApiError.forbidden("Only employees can submit work for review");
  const work = await Work.findOne(byIdOrCode(req.params.id)).lean();
  if (!work) throw ApiError.notFound("Work not found");
  assertEmployeeOwnsWork(req.user, work);
  assertTransition(work, "SUBMITTED");

  const actor = req.user?.name ?? "Employee";
  const now = new Date();
  const employeeReport = {
    summary: req.body.summary,
    remarks: req.body.remarks ?? "",
    timeSpent: req.body.timeSpent ?? "",
    files: work.employeeReport?.files ?? [],
    screenshots: work.employeeReport?.screenshots ?? [],
    submittedAt: now,
  };

  const updated = await Work.findOneAndUpdate(
    { _id: work._id, status: work.status },
    {
      $set: {
        employeeReport,
        status: "SUBMITTED",
        blockedReason: "",
      },
      $push: {
        activity: {
          label: "Submitted for Review",
          actor,
          description: `${req.body.summary} (at ${work.progress ?? 0}%)`,
          timestamp: now,
        },
      },
    },
    { new: true }
  );
  if (!updated) throw ApiError.conflict("Work status changed concurrently; please refresh and retry");

  if (updated.employeeId) await recalcEmployeeStats(updated.employeeId);
  await notifyWork(`${actor} submitted work`, `${updated.title} (${updated.progress}%) is ready for review`, `/master-admin/work/${updated.code}`);
  dispatchWorkAutomationEmail({
    work: updated,
    templateKey: "WORK_MILESTONE_COMPLETED",
    customMessage: req.body.summary,
    idempotencyKey: `work:${updated._id}:submitted:${updated.revisionHistory?.length || 0}`,
  });
  emitEvent("work:updated", updated.toJSON());

  return sendSuccess(res, updated.toJSON());
});

/** PUT /api/works/:id/checklist — Admin maintains the lightweight checklist */
export const replaceChecklist = asyncHandler(async (req, res) => {
  const work = await Work.findOne(byIdOrCode(req.params.id));
  if (!work) throw ApiError.notFound("Work not found");
  const existing = new Map((work.checklist || []).map((item) => [String(item._id), item]));
  const checklist = req.body.items.map((item, index) => {
    const previous = item.id ? existing.get(String(item.id)) : null;
    return {
      _id: previous?._id,
      title: item.title,
      description: item.description,
      required: item.required,
      completed: previous?.completed ?? false,
      completedByName: previous?.completedByName ?? "",
      completedAt: previous?.completedAt,
      displayOrder: item.displayOrder ?? index,
    };
  });
  work.checklist = checklist;
  work.checklistProgressEnabled = req.body.checklistProgressEnabled;
  if (work.checklistProgressEnabled && checklist.length) {
    const completed = checklist.filter((item) => item.completed).length;
    work.progress = Math.round((completed / checklist.length) * 100);
  }
  work.log("Checklist Updated", req.user?.name ?? "Admin");
  await work.save();
  emitEvent("work:updated", work.toJSON());
  return sendSuccess(res, work.toJSON());
});

/** PATCH /api/works/:id/checklist/:itemId — assigned employee can complete/reopen */
export const toggleChecklistItem = asyncHandler(async (req, res) => {
  const work = await Work.findOne(byIdOrCode(req.params.id));
  if (!work) throw ApiError.notFound("Work not found");
  assertEmployeeOwnsWork(req.user, work);
  if (!["ASSIGNED", "IN_PROGRESS", "CHANGES_REQUESTED"].includes(work.status)) {
    throw ApiError.conflict("Checklist cannot be changed while work is under review or complete");
  }
  const item = (work.checklist || []).find((candidate) => String(candidate._id) === String(req.params.itemId));
  if (!item) throw ApiError.notFound("Checklist item not found");
  item.completed = req.body.completed;
  item.completedByName = req.body.completed ? (req.user?.name ?? "Employee") : "";
  item.completedAt = req.body.completed ? new Date() : undefined;
  if (work.checklistProgressEnabled && work.checklist.length) {
    const completed = work.checklist.filter((candidate) => candidate.completed).length;
    work.progress = Math.round((completed / work.checklist.length) * 100);
  }
  work.log(
    req.body.completed ? "Checklist Item Completed" : "Checklist Item Reopened",
    req.user?.name ?? "Employee",
    item.title
  );
  await work.save();
  await recalcEmployeeStats(work.employeeId);
  notifyWork("Checklist updated", `${work.code}: ${item.title}`, `/master-admin/work/${work.code}`);
  emitEvent("work:updated", work.toJSON());
  return sendSuccess(res, work.toJSON());
});

/** POST /api/works/:id/blocker */
export const reportBlocker = asyncHandler(async (req, res) => {
  const work = await Work.findOne(byIdOrCode(req.params.id));
  if (!work) throw ApiError.notFound("Work not found");
  assertEmployeeOwnsWork(req.user, work);
  const now = new Date();
  work.blocker = {
    ...req.body,
    status: "ACTIVE",
    reportedByName: req.user?.name ?? "Employee",
    reportedAt: now,
  };
  work.blockedReason = req.body.description;
  work.log("Blocker Reported", req.user?.name ?? "Employee", `${req.body.category}: ${req.body.description}`);
  await work.save();
  await Promise.all([
    notifyWork("Work blocker reported", `${work.code}: ${req.body.category}`, `/master-admin/work/${work.code}`),
    recalcEmployeeStats(work.employeeId),
  ]);
  emitEvent("work:updated", work.toJSON());
  return sendSuccess(res, work.toJSON());
});

/** POST /api/works/:id/blocker/resolve */
export const resolveBlocker = asyncHandler(async (req, res) => {
  const work = await Work.findOne(byIdOrCode(req.params.id));
  if (!work) throw ApiError.notFound("Work not found");
  if (!work.blocker || work.blocker.status !== "ACTIVE") throw ApiError.badRequest("No active blocker");
  work.blocker.status = "RESOLVED";
  work.blocker.resolutionNote = req.body.resolutionNote;
  work.blocker.resolvedByName = req.user?.name ?? "Admin";
  work.blocker.resolvedAt = new Date();
  work.blockedReason = "";
  work.log("Blocker Resolved", req.user?.name ?? "Admin", req.body.resolutionNote);
  await work.save();
  if (work.employeeId) {
    await notifyEmployee(work.employeeId, {
      title: "Blocker resolved",
      description: `${work.code}: ${req.body.resolutionNote || "The blocker has been resolved."}`,
      href: `/employee/tasks/${work.code}`,
    });
  }
  emitEvent("work:updated", work.toJSON());
  return sendSuccess(res, work.toJSON());
});

/** POST /api/works/:id/deadline-extension */
export const requestDeadlineExtension = asyncHandler(async (req, res) => {
  const work = await Work.findOne(byIdOrCode(req.params.id));
  if (!work) throw ApiError.notFound("Work not found");
  assertEmployeeOwnsWork(req.user, work);
  if ((work.deadlineExtensions || []).some((item) => item.status === "PENDING")) {
    throw ApiError.conflict("A deadline extension request is already pending");
  }
  const requestedDeadline = new Date(req.body.requestedDeadline);
  if (!Number.isFinite(requestedDeadline.getTime()) || requestedDeadline <= new Date(work.deadline)) {
    throw ApiError.badRequest("Requested deadline must be later than the current deadline");
  }
  work.deadlineExtensions.push({
    currentDeadline: work.deadline,
    requestedDeadline,
    reason: req.body.reason,
    supportingNote: req.body.supportingNote,
    status: "PENDING",
    requestedByName: req.user?.name ?? "Employee",
    requestedAt: new Date(),
  });
  work.log("Deadline Extension Requested", req.user?.name ?? "Employee", req.body.reason);
  await work.save();
  await notifyWork("Deadline extension requested", `${work.code}: ${req.body.reason}`, `/master-admin/work/${work.code}`);
  emitEvent("work:updated", work.toJSON());
  return sendSuccess(res, work.toJSON());
});

/** POST /api/works/:id/deadline-extension/:requestId */
export const reviewDeadlineExtension = asyncHandler(async (req, res) => {
  const work = await Work.findOne(byIdOrCode(req.params.id));
  if (!work) throw ApiError.notFound("Work not found");
  const request = (work.deadlineExtensions || []).find((item) => String(item._id) === String(req.params.requestId));
  if (!request) throw ApiError.notFound("Deadline extension request not found");
  if (request.status !== "PENDING") throw ApiError.badRequest("Deadline extension request already reviewed");
  const approved = req.body.decision === "APPROVE";
  request.status = approved ? "APPROVED" : "REJECTED";
  request.reviewedByName = req.user?.name ?? "Admin";
  request.reviewedAt = new Date();
  request.reviewNote = req.body.reviewNote;
  if (approved) work.deadline = request.requestedDeadline;
  work.log(
    approved ? "Deadline Extension Approved" : "Deadline Extension Rejected",
    req.user?.name ?? "Admin",
    req.body.reviewNote || (approved ? "Requested deadline approved" : "Requested deadline rejected")
  );
  await work.save();
  if (work.employeeId) {
    await notifyEmployee(work.employeeId, {
      title: approved ? "Deadline extension approved" : "Deadline extension rejected",
      description: `${work.code}: ${req.body.reviewNote || (approved ? "Your requested deadline was approved." : "Your requested deadline was rejected.")}`,
      href: `/employee/tasks/${work.code}`,
    });
  }
  emitEvent("work:updated", work.toJSON());
  return sendSuccess(res, work.toJSON());
});

/** POST /api/works/:id/submissions — versioned employee submission */
export const submitVersion = asyncHandler(async (req, res) => {
  const work = await Work.findOne(byIdOrCode(req.params.id));
  if (!work) throw ApiError.notFound("Work not found");
  assertEmployeeOwnsWork(req.user, work);
  if (!["IN_PROGRESS", "CHANGES_REQUESTED"].includes(work.status)) {
    throw ApiError.conflict("Work is not editable for submission");
  }
  const requiredIncomplete = (work.checklist || []).filter((item) => item.required && !item.completed);
  if (requiredIncomplete.length) {
    throw ApiError.badRequest(`Complete required checklist items: ${requiredIncomplete.map((item) => item.title).join(", ")}`);
  }
  const files = await FileAsset.find({
    _id: { $in: req.body.fileIds },
    workId: work._id,
  }).lean();
  if (files.length !== req.body.fileIds.length) throw ApiError.badRequest("One or more deliverable files are invalid");
  const nextVersion = (work.submissions || []).reduce((max, item) => Math.max(max, item.version || 0), 0) + 1;
  const version = {
    version: nextVersion,
    summary: req.body.summary,
    completedDeliverables: req.body.completedDeliverables,
    remarks: req.body.remarks,
    externalLinks: req.body.externalLinks,
    files: files.map((file) => ({
      name: file.name,
      url: `/api/files/${file._id}/download`,
      type: file.type,
      size: file.size,
      uploadedBy: file.uploadedBy,
      uploadedAt: file.uploadedAt,
    })),
    checklistSnapshot: (work.checklist || []).map((item) => item.toJSON ? item.toJSON() : item),
    progressSnapshot: work.progress,
    submittedByName: req.user?.name ?? "Employee",
    submittedAt: new Date(),
    reviewStatus: "SUBMITTED",
  };
  work.submissions.push(version);
  work.attachments = version.files;
  work.employeeReport = {
    summary: req.body.summary,
    remarks: req.body.remarks,
    timeSpent: work.employeeReport?.timeSpent ?? "",
    files: version.files,
    screenshots: work.employeeReport?.screenshots ?? [],
    submittedAt: version.submittedAt,
  };
  assertTransition(work, "SUBMITTED");
  work.status = "SUBMITTED";
  work.blockedReason = "";
  work.log("Submitted for Review", req.user?.name ?? "Employee", `Version ${nextVersion}: ${req.body.summary}`);
  await work.save();
  await recalcEmployeeStats(work.employeeId);
  await notifyWork(
    "Work submitted for review",
    `${work.code} submission version ${nextVersion} is ready for review`,
    `/master-admin/work/${work.code}`
  );
  emitEvent("work:updated", work.toJSON());
  return sendSuccess(res, work.toJSON());
});

/** POST /api/works/:id/submissions/review */
export const reviewSubmission = asyncHandler(async (req, res) => {
  const work = await Work.findOne(byIdOrCode(req.params.id));
  if (!work) throw ApiError.notFound("Work not found");
  if (work.status !== "SUBMITTED") throw ApiError.badRequest("Work is not awaiting review");
  const submission = (work.submissions || []).find((item) => String(item._id) === String(req.body.submissionId));
  if (!submission) throw ApiError.notFound("Submission version not found");
  const approved = req.body.decision === "APPROVE";
  submission.reviewStatus = approved ? "APPROVED" : "CHANGES_REQUESTED";
  submission.feedback = req.body.feedback;
  submission.reviewedByName = req.user?.name ?? "Admin";
  submission.reviewedAt = new Date();
  const nextStatus = approved ? "APPROVED" : "CHANGES_REQUESTED";
  assertTransition(work, nextStatus);
  work.status = nextStatus;
  work.log(
    approved ? "Submission Approved" : "Changes Requested",
    req.user?.name ?? "Admin",
    req.body.feedback || `Submission version ${submission.version}`
  );
  if (!approved) {
    work.revisionHistory.push({
      notes: req.body.feedback || `Changes required for submission version ${submission.version}`,
      priority: work.priority,
      requestedBy: req.user?._id,
      requestedAt: new Date(),
    });
  }
  await work.save();
  if (work.employeeId) {
    await notifyEmployee(work.employeeId, {
      title: approved ? "Submission approved" : "Changes requested",
      description: `${work.code}: ${req.body.feedback || (approved ? "Submission approved." : "Please revise your submission.")}`,
      href: `/employee/tasks/${work.code}`,
    });
  }
  emitEvent("work:updated", work.toJSON());
  return sendSuccess(res, work.toJSON());
});

/** POST /api/works/:id/approve */
export const approveWork = asyncHandler(async (req, res) => {
  const work = await Work.findOne(byIdOrCode(req.params.id)).lean();
  if (!work) throw ApiError.notFound("Work not found");
  assertTransition(work, "APPROVED");

  const updated = await Work.findOneAndUpdate(
    { _id: work._id, status: work.status },
    {
      $set: { status: "APPROVED" },
      $push: {
        activity: {
          label: "Work Approved",
          actor: req.user?.name ?? "Admin",
          timestamp: new Date(),
        },
      },
    },
    { new: true }
  );
  if (!updated) throw ApiError.conflict("Work status changed concurrently; please refresh and retry");

  if (updated.employeeId) await recalcEmployeeStats(updated.employeeId);

  await Promise.all([
    notifyWork("Work approved", `${updated.title} was approved`, `/master-admin/work/${updated.code}`),
    updated.employeeId
      ? notifyEmployee(updated.employeeId, {
          title: "Work approved",
          description: `${updated.title} was approved and is awaiting Admin completion.`,
          href: `/employee/tasks/${updated.code}`,
        })
      : null,
  ]);
  emitEvent("work:updated", updated.toJSON());

  return sendSuccess(res, updated.toJSON());
});

/** POST /api/works/:id/request-changes */
export const requestChanges = asyncHandler(async (req, res) => {
  const work = await Work.findOne(byIdOrCode(req.params.id)).lean();
  if (!work) throw ApiError.notFound("Work not found");
  assertTransition(work, "CHANGES_REQUESTED");

  const { notes, priority, deadline } = req.body;
  const now = new Date();
  const setFields = {
    status: "CHANGES_REQUESTED",
    priority,
  };
  if (deadline) setFields.deadline = new Date(deadline);

  const updated = await Work.findOneAndUpdate(
    { _id: work._id, status: work.status },
    {
      $set: setFields,
      $push: {
        revisionHistory: {
          notes,
          priority,
          deadline: deadline ? new Date(deadline) : undefined,
          requestedBy: req.user?._id,
          requestedAt: now,
        },
        activity: {
          label: "Changes Requested",
          actor: req.user?.name ?? "Admin",
          description: notes,
          timestamp: now,
        },
      },
    },
    { new: true }
  );
  if (!updated) throw ApiError.conflict("Work status changed concurrently; please refresh and retry");

  if (updated.employeeId) await recalcEmployeeStats(updated.employeeId);

  await Promise.all([
    notifyWork("Revision requested", `${updated.title}: ${notes.slice(0, 90)}`, `/master-admin/work/${updated.code}`),
    updated.employeeId
      ? notifyEmployee(updated.employeeId, {
          title: "Changes requested",
          description: `${updated.title}: ${notes.slice(0, 300)}`,
          href: `/employee/tasks/${updated.code}`,
        })
      : null,
  ]);
  emitEvent("work:updated", updated.toJSON());

  return sendSuccess(res, updated.toJSON());
});

/** POST /api/works/:id/complete */
export const completeWork = asyncHandler(async (req, res) => {
  const work = await Work.findOne(byIdOrCode(req.params.id)).lean();
  if (!work) throw ApiError.notFound("Work not found");
  assertTransition(work, "COMPLETED");

  const updated = await Work.findOneAndUpdate(
    { _id: work._id, status: work.status },
    {
      $set: {
        status: "COMPLETED",
        progress: 100,
        completedAt: new Date(),
        completedByName: req.user?.name ?? "Admin",
      },
      $push: {
        activity: {
          label: "Marked Completed",
          actor: req.user?.name ?? "Admin",
          timestamp: new Date(),
        },
      },
    },
    { new: true }
  );
  if (!updated) throw ApiError.conflict("Work status changed concurrently; please refresh and retry");

  if (updated.employeeId) await recalcEmployeeStats(updated.employeeId);
  if (updated.employeeId) {
    await notifyEmployee(updated.employeeId, {
      title: "Work completed",
      description: `${updated.title} has been marked complete by Admin.`,
      href: `/employee/tasks/${updated.code}`,
    });
  }

  emitEvent("work:updated", updated.toJSON());
  dispatchWorkAutomationEmail({
    work: updated,
    templateKey: "WORK_COMPLETION",
    idempotencyKey: `work:${updated._id}:completed`,
  });
  return sendSuccess(res, updated.toJSON());
});

/** DELETE /api/works/:id */
export const deleteWork = asyncHandler(async (req, res) => {
  const work = await Work.findOneAndDelete(byIdOrCode(req.params.id));
  if (!work) throw ApiError.notFound("Work not found");
  if (work.employeeId) await recalcEmployeeStats(work.employeeId);
  return sendSuccess(res, { id: String(work._id), deleted: true });
});
