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
  const { search, status, priority, employeeId, clientId, leadId, upcomingOnly } = query;

  if (search) {
    const rx = new RegExp(escapeRegex(search), "i");
    filter.$or = [{ title: rx }, { clientName: rx }, { code: rx }, { service: rx }];
  }
  if (status && status !== "All") filter.status = status;
  if (priority && priority !== "All") filter.priority = priority;
  if (clientId) filter.clientId = clientId;
  if (leadId) filter.leadId = isObjectId(leadId) ? leadId : { $in: [] };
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
        ? "-activity -attachments -revisionHistory -employeeReport -acceptedAmountPaise"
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
  const project = work.projectId
    ? await Project.findById(work.projectId).select("name code").lean()
    : null;
  const result = work.toJSON();
  if (project) {
    result.project = { id: String(project._id), name: project.name, code: project.code };
  }
  if (req.user?.role === "EMPLOYEE") {
    delete result.acceptedAmountPaise;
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
  const { clientId, employeeId, leadId, deadline, startDate, ...rest } = req.body;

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
    startDate: startDate ? new Date(startDate) : undefined,
    deadline: new Date(deadline),
    status: employee ? "ASSIGNED" : "UNASSIGNED",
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

  Object.assign(work, req.body, req.body.deadline ? { deadline: new Date(req.body.deadline) } : {});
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

  work.employeeId = employee._id;
  if (work.status === "UNASSIGNED") work.status = "ASSIGNED";
  work.log(previousEmployeeId ? `Reassigned to ${employee.name}` : `Assigned to ${employee.name}`, req.user?.name ?? "Admin");
  await work.save();

  await Promise.all([
    recalcEmployeeStats(employee._id),
    previousEmployeeId && String(previousEmployeeId) !== String(employee._id)
      ? recalcEmployeeStats(previousEmployeeId)
      : null,
  ]);

  await Promise.all([
    notifyWork("Work assigned", `${work.title} assigned to ${employee.name}`, `/master-admin/work/${work.code}`),
    notifyEmployee(employee._id, {
      title: previousEmployeeId ? "Task reassigned to you" : "New task assigned to you",
      description: work.title,
      href: `/employee/tasks/${work.code}`,
    }),
    previousEmployeeId
      ? notifyEmployee(previousEmployeeId, {
          title: "Task reassigned",
          description: `${work.code} was reassigned to ${employee.name}.`,
        })
      : null,
  ]);
  upsertWorkConversation(work, req.user?._id).catch(() => {});
  if (!previousEmployeeId) {
    dispatchWorkAutomationEmail({
      work,
      templateKey: "WORK_ORDER_STARTED",
      assigneeName: employee.name,
      idempotencyKey: `work:${work._id}:started:${employee._id}`,
    });
  }
  emitEvent("work:updated", work.toJSON());

  return sendSuccess(res, work.toJSON());
});

/** PATCH /api/works/:id/progress */
export const updateProgress = asyncHandler(async (req, res) => {
  if (req.user?.role !== "EMPLOYEE") throw ApiError.forbidden("Only employees can update work progress");
  const work = await Work.findOne(byIdOrCode(req.params.id));
  if (!work) throw ApiError.notFound("Work not found");
  assertEmployeeOwnsWork(req.user, work);

  if (!["ASSIGNED", "IN_PROGRESS", "CHANGES_REQUESTED"].includes(work.status)) {
    throw ApiError.conflict("Progress cannot be changed while work is under review or complete");
  }

  const previousBlockedReason = work.blockedReason;
  const isStarting = work.status !== "IN_PROGRESS" && (
    req.body.start || (
      ["ASSIGNED", "CHANGES_REQUESTED"].includes(work.status) &&
      req.body.progress !== undefined &&
      req.body.progress > 0
    )
  );
  if (isStarting) {
    if (work.status !== "IN_PROGRESS") assertTransition(work, "IN_PROGRESS");
    work.status = "IN_PROGRESS";
  }
  if (req.body.progress !== undefined) work.progress = req.body.progress;
  if (req.body.progressNote !== undefined) work.progressNote = req.body.progressNote;
  if (req.body.blockedReason !== undefined) work.blockedReason = req.body.blockedReason;

  const actor = req.user?.name ?? "Employee";
  const details = [
    req.body.progress !== undefined ? `Progress: ${req.body.progress}%` : "",
    req.body.progressNote || "",
    req.body.blockedReason ? `Blocked: ${req.body.blockedReason}` : "",
    previousBlockedReason && req.body.blockedReason === "" ? "Block cleared" : "",
  ].filter(Boolean);
  work.log(isStarting ? "Work Started" : "Progress Updated", actor, details.join(" · "));
  await work.save();

  if (work.employeeId) await recalcEmployeeStats(work.employeeId);
  if (isStarting || [25, 50, 75].includes(Number(work.progress))) {
    dispatchWorkAutomationEmail({
      work,
      templateKey: "PROJECT_PROGRESS_UPDATE",
      idempotencyKey: `work:${work._id}:progress:${work.progress}:${work.status}`,
    });
  }
  return sendSuccess(res, work.toJSON());
});

/** POST /api/works/:id/submit — employee hands work back for review. */
export const submitWork = asyncHandler(async (req, res) => {
  if (req.user?.role !== "EMPLOYEE") throw ApiError.forbidden("Only employees can submit work for review");
  const work = await Work.findOne(byIdOrCode(req.params.id));
  if (!work) throw ApiError.notFound("Work not found");
  assertEmployeeOwnsWork(req.user, work);
  assertTransition(work, "SUBMITTED");

  const actor = req.user?.name ?? "Employee";
  work.employeeReport = {
    summary: req.body.summary,
    remarks: req.body.remarks ?? "",
    timeSpent: req.body.timeSpent ?? "",
    files: work.employeeReport?.files ?? [],
    screenshots: work.employeeReport?.screenshots ?? [],
    submittedAt: new Date(),
  };
  work.status = "SUBMITTED";
  work.progress = 100;
  work.blockedReason = "";
  work.log("Submitted for Review", actor, req.body.summary);
  await work.save();

  if (work.employeeId) await recalcEmployeeStats(work.employeeId);
  await notifyWork(`${actor} submitted work`, `${work.title} is ready for review`, `/master-admin/work/${work.code}`);
  dispatchWorkAutomationEmail({
    work,
    templateKey: "WORK_MILESTONE_COMPLETED",
    customMessage: req.body.summary,
    idempotencyKey: `work:${work._id}:submitted:${work.revisionHistory?.length || 0}`,
  });
  emitEvent("work:updated", work.toJSON());

  return sendSuccess(res, work.toJSON());
});

/** POST /api/works/:id/approve */
export const approveWork = asyncHandler(async (req, res) => {
  const work = await Work.findOne(byIdOrCode(req.params.id));
  if (!work) throw ApiError.notFound("Work not found");
  assertTransition(work, "APPROVED");

  work.status = "APPROVED";
  work.log("Work Approved", req.user?.name ?? "Admin");
  await work.save();

  if (work.employeeId) await recalcEmployeeStats(work.employeeId);

  await Promise.all([
    notifyWork("Work approved", `${work.title} was approved`, `/master-admin/work/${work.code}`),
    work.employeeId
      ? notifyEmployee(work.employeeId, {
          title: "Work approved",
          description: `${work.title} was approved and is awaiting Admin completion.`,
          href: `/employee/tasks/${work.code}`,
        })
      : null,
  ]);
  upsertWorkConversation(work, req.user?._id).catch(() => {});
  if (!previousEmployeeId) {
    dispatchWorkAutomationEmail({
      work,
      templateKey: "WORK_ORDER_STARTED",
      assigneeName: employee.name,
      idempotencyKey: `work:${work._id}:started:${employee._id}`,
    });
  }
  emitEvent("work:updated", work.toJSON());

  return sendSuccess(res, work.toJSON());
});

/** POST /api/works/:id/request-changes */
export const requestChanges = asyncHandler(async (req, res) => {
  const work = await Work.findOne(byIdOrCode(req.params.id));
  if (!work) throw ApiError.notFound("Work not found");
  assertTransition(work, "CHANGES_REQUESTED");

  const { notes, priority, deadline } = req.body;
  work.revisionHistory.push({
    notes,
    priority,
    deadline: deadline ? new Date(deadline) : undefined,
    requestedBy: req.user?._id,
    requestedAt: new Date(),
  });
  work.status = "CHANGES_REQUESTED";
  work.priority = priority;
  if (deadline) work.deadline = new Date(deadline);
  work.log("Changes Requested", req.user?.name ?? "Admin", notes);
  await work.save();

  if (work.employeeId) await recalcEmployeeStats(work.employeeId);

  await Promise.all([
    notifyWork("Revision requested", `${work.title}: ${notes.slice(0, 90)}`, `/master-admin/work/${work.code}`),
    work.employeeId
      ? notifyEmployee(work.employeeId, {
          title: "Changes requested",
          description: `${work.title}: ${notes.slice(0, 300)}`,
          href: `/employee/tasks/${work.code}`,
        })
      : null,
  ]);
  upsertWorkConversation(work, req.user?._id).catch(() => {});
  if (!previousEmployeeId) {
    dispatchWorkAutomationEmail({
      work,
      templateKey: "WORK_ORDER_STARTED",
      assigneeName: employee.name,
      idempotencyKey: `work:${work._id}:started:${employee._id}`,
    });
  }
  emitEvent("work:updated", work.toJSON());

  return sendSuccess(res, work.toJSON());
});

/** POST /api/works/:id/complete */
export const completeWork = asyncHandler(async (req, res) => {
  const work = await Work.findOne(byIdOrCode(req.params.id));
  if (!work) throw ApiError.notFound("Work not found");
  assertTransition(work, "COMPLETED");

  work.status = "COMPLETED";
  work.progress = 100;
  work.log("Marked Completed", req.user?.name ?? "Admin");
  await work.save();

  if (work.employeeId) await recalcEmployeeStats(work.employeeId);
  if (work.employeeId) {
    await notifyEmployee(work.employeeId, {
      title: "Work completed",
      description: `${work.title} has been marked complete by Admin.`,
      href: `/employee/tasks/${work.code}`,
    });
  }

  emitEvent("work:updated", work.toJSON());
  dispatchWorkAutomationEmail({
    work,
    templateKey: "WORK_COMPLETION",
    idempotencyKey: `work:${work._id}:completed`,
  });
  return sendSuccess(res, work.toJSON());
});

/** DELETE /api/works/:id */
export const deleteWork = asyncHandler(async (req, res) => {
  const work = await Work.findOneAndDelete(byIdOrCode(req.params.id));
  if (!work) throw ApiError.notFound("Work not found");
  if (work.employeeId) await recalcEmployeeStats(work.employeeId);
  return sendSuccess(res, { id: String(work._id), deleted: true });
});
