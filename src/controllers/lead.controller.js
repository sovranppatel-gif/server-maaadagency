import mongoose from "mongoose";
import { Lead } from "../models/Lead.js";
import { LeadFollowUp } from "../models/LeadFollowUp.js";
import { LeadVisit } from "../models/LeadVisit.js";
import { Client } from "../models/Client.js";
import { Employee } from "../models/Employee.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess, sendCreated } from "../utils/apiResponse.js";
import { buildMeta, byIdOrCode, escapeRegex, getPagination, getSort, isObjectId } from "../utils/query.js";
import { q } from "../middleware/validate.js";
import { leadSchemas } from "../validators/index.js";
import { normalisePhone, prettyPhone, avatarColorFor } from "../utils/format.js";
import { recalcClientStats } from "../services/stats.service.js";
import { notifyEmployee, notifyOnce, notifyWork } from "../services/notification.service.js";
import { reassignActiveLeadVisits } from "./visit.controller.js";
import { emitEvent } from "../config/socket.js";
import { upsertLeadConversation } from "../services/firebaseChat.service.js";

/** Translates dashboard filters into a Mongo query without widening employee access. */
function resolveEmployeeObjectId(user) {
  const raw = user?.employee?._id ?? user?.employee;
  if (!raw || !isObjectId(raw)) return null;
  return new mongoose.Types.ObjectId(String(raw));
}

function buildFilter(query, user) {
  const filter = {};
  const {
    search,
    status,
    priority,
    quality,
    source,
    creationSource,
    createdByEmployeeId,
    createdByMe,
    unassigned,
    qualified,
    service,
    employeeId,
  } = query;

  if (search) {
    const rx = new RegExp(escapeRegex(search), "i");
    filter.$or = [
      { clientName: rx },
      { contactPersonName: rx },
      { company: rx },
      { requirement: rx },
      { phone: rx },
      { alternatePhone: rx },
      { email: rx },
      { code: rx },
      { service: rx },
      { quality: rx },
    ];
  }
  if (status && status !== "All") filter.status = status;
  if (priority && priority !== "All") filter.priority = priority;
  if (quality === "UNCLASSIFIED") {
    filter.quality = null;
  } else if (quality && quality !== "All") {
    filter.quality = quality;
  } else if (qualified === "true") {
    filter.quality = { $in: ["HOT", "WARM", "COLD", "TRY", "WASTE"] };
  }
  if (source && source !== "All") filter.source = source;
  if (creationSource && creationSource !== "All") filter.creationSource = creationSource;
  if (service && service !== "All") filter.service = service;

  if (user?.role === "EMPLOYEE") {
    const assignedTo = resolveEmployeeObjectId(user);
    filter.assignedEmployeeId = assignedTo ?? { $in: [] };
    if (createdByMe === "true") {
      filter.createdByEmployeeId = assignedTo ?? { $in: [] };
    }
  } else {
    if (unassigned === "true" || employeeId === "unassigned") {
      filter.assignedEmployeeId = null;
    } else if (employeeId && employeeId !== "All") {
      filter.assignedEmployeeId = isObjectId(employeeId) ? new mongoose.Types.ObjectId(String(employeeId)) : { $in: [] };
    }
    if (createdByEmployeeId && createdByEmployeeId !== "All") {
      if (!isObjectId(createdByEmployeeId)) throw ApiError.badRequest("Invalid creator employee ID");
      filter.createdByEmployeeId = new mongoose.Types.ObjectId(String(createdByEmployeeId));
    }
  }
  return filter;
}

function canEmployeeAccessLead(user, lead) {
  const employeeId = resolveEmployeeObjectId(user);
  return user?.role !== "EMPLOYEE" || Boolean(employeeId && String(lead.assignedEmployeeId) === String(employeeId));
}

function leadResponse(lead) {
  const data = lead.toJSON();
  delete data.submissionKey;
  if (Array.isArray(data.qualityHistory)) {
    data.qualityHistory = data.qualityHistory.map(({ actorId: _actorId, ...entry }) => entry);
  }
  return data;
}

function leadResponseForUser(lead, user) {
  const data = leadResponse(lead);
  if (user?.role === "EMPLOYEE") {
    delete data.budget;
    delete data.internalRemarks;
    delete data.activity;
    delete data.attachments;
    delete data.importMetadata;
    delete data.createdBy;
    delete data.assignedBy;
    if (Array.isArray(data.reassignmentHistory)) {
      data.reassignmentHistory = data.reassignmentHistory.map(({ reassignedBy: _actor, ...entry }) => entry);
    }
  }
  return data;
}

/** GET /api/leads */
export const listLeads = asyncHandler(async (req, res) => {
  const query = q(req);
  const { page, limit, skip } = getPagination(query);
  const sort = getSort(query, ["createdAt", "updatedAt", "priority", "status", "deadline"]);
  const filter = buildFilter(query, req.user);

  const [items, total] = await Promise.all([
    Lead.find(filter)
      .select(
        req.user.role === "EMPLOYEE"
          ? "-activity -attachments -qualityHistory -historicalFollowUps -importMetadata -budget -internalRemarks -createdBy -assignedBy"
          : "-activity -attachments -qualityHistory -historicalFollowUps -importMetadata"
      )
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .lean(),
    Lead.countDocuments(filter),
  ]);

  return sendSuccess(
    res,
    items.map((doc) => ({
      ...doc,
      id: String(doc._id),
      _id: undefined,
      clientId: doc.clientId ? String(doc.clientId) : undefined,
      assignedEmployeeId: doc.assignedEmployeeId ? String(doc.assignedEmployeeId) : undefined,
      createdByEmployeeId: doc.createdByEmployeeId ? String(doc.createdByEmployeeId) : undefined,
    })),
    { meta: buildMeta({ page, limit, total }) }
  );
});

/** GET /api/leads/stats — counters for the Leads page header cards. */
export const leadStats = asyncHandler(async (req, res) => {
  const isEmployee = req.user?.role === "EMPLOYEE";
  const assignedTo = resolveEmployeeObjectId(req.user);
  const filter = isEmployee
    ? { assignedEmployeeId: assignedTo ?? { $in: [] } }
    : {};
  const [grouped, qualityGrouped, total, employeeCreated, unassigned, createdByMe] = await Promise.all([
    Lead.aggregate([{ $match: filter }, { $group: { _id: "$status", count: { $sum: 1 } } }]),
    Lead.aggregate([{ $match: filter }, { $group: { _id: { $ifNull: ["$quality", "UNCLASSIFIED"] }, count: { $sum: 1 } } }]),
    Lead.countDocuments(filter),
    isEmployee ? 0 : Lead.countDocuments({ creationSource: "EMPLOYEE_MANUAL" }),
    isEmployee ? 0 : Lead.countDocuments({ assignedEmployeeId: null }),
    isEmployee && assignedTo ? Lead.countDocuments({ ...filter, createdByEmployeeId: assignedTo }) : 0,
  ]);

  const byStatus = Object.fromEntries(grouped.map((g) => [g._id, g.count]));
  const byQuality = Object.fromEntries(qualityGrouped.map((g) => [g._id, g.count]));
  const qualified = Object.entries(byQuality)
    .filter(([key]) => key !== "UNCLASSIFIED")
    .reduce((sum, [, count]) => sum + count, 0);

  return sendSuccess(res, {
    total,
    new: byStatus.New ?? 0,
    assigned: byStatus.Assigned ?? 0,
    inProgress: byStatus["In Progress"] ?? 0,
    converted: (byStatus.Approved ?? 0) + (byStatus.Completed ?? 0),
    employeeCreated,
    unassigned,
    qualified,
    createdByMe,
    byStatus,
    byQuality,
  });
});

/** GET /api/leads/:id — accepts an ObjectId or a code such as LD-1042. */
export const getLead = asyncHandler(async (req, res) => {
  const lead = await Lead.findOne(byIdOrCode(req.params.id));
  if (!lead) throw ApiError.notFound("Lead not found");
  if (!canEmployeeAccessLead(req.user, lead)) throw ApiError.notFound("Lead not found");
  return sendSuccess(res, leadResponseForUser(lead, req.user));
});

/** POST /api/leads — Admin or active Employee manual entry; stored in central Lead collection. */
export const createLead = asyncHandler(async (req, res) => {
  const body = { ...req.body };
  const isEmployeeCreator = req.user?.role === "EMPLOYEE";
  const submissionKey = req.get("Idempotency-Key")?.trim();
  if (submissionKey && !/^[\w-]{8,100}$/.test(submissionKey)) {
    throw ApiError.badRequest("Invalid idempotency key");
  }
  const scopedSubmissionKey = submissionKey
    ? (isEmployeeCreator ? `emp:${req.user._id}:${submissionKey}` : submissionKey)
    : undefined;
  if (scopedSubmissionKey) {
    const previous = await Lead.findOne({ submissionKey: scopedSubmissionKey }).select("+submissionKey");
    if (previous) return sendSuccess(res, leadResponseForUser(previous, req.user));
  }

  let employee = null;
  if (isEmployeeCreator) {
    const employeeId = req.user.employee?._id ?? req.user.employee;
    const activeEmployee = employeeId ? await Employee.findById(employeeId) : null;
    if (!activeEmployee || activeEmployee.isActive === false) {
      throw ApiError.forbidden("An active employee account is required to create leads");
    }
    employee = activeEmployee;
  } else if (body.assignedEmployeeId?.trim()) {
    const targetEmployeeId = body.assignedEmployeeId.trim();
    if (!isObjectId(targetEmployeeId)) {
      throw ApiError.badRequest("Invalid assigned employee ID");
    }
    employee = await Employee.findById(targetEmployeeId);
    if (!employee || !employee.isActive) {
      throw ApiError.badRequest("Assigned employee was not found or is deactivated");
    }
  }

  const phone = normalisePhone(body.phone);
  const alternatePhone = body.alternatePhone ? normalisePhone(body.alternatePhone) : undefined;

  // Check for existing active leads on the same normalized mobile number as a non-blocking warning.
  const existingMatches = await Lead.find({ phone }).select("code clientName status").limit(3).lean();
  const warnings = existingMatches.length
    ? [`Existing lead(s) found for mobile ${prettyPhone(phone)}: ${existingMatches.map((m) => m.code || m.clientName).join(", ")}`]
    : [];

  let client = !isEmployeeCreator && body.clientId
    ? await Client.findById(body.clientId)
    : await Client.findOne({ phone });
  if (!isEmployeeCreator && body.clientId && !client) throw ApiError.badRequest("Client not found");
  if (!client) {
    const name = body.contactPersonName || body.clientName || body.company || prettyPhone(phone);
    try {
      client = await Client.create({
        name,
        company: body.company || body.clientName || undefined,
        phone,
        phoneDisplay: prettyPhone(phone),
        email: body.email || undefined,
        avatarColor: avatarColorFor(phone),
      });
    } catch (err) {
      if (err?.code !== 11000 || !err.keyPattern?.phone) throw err;
      client = await Client.findOne({ phone });
      if (!client) throw err;
    }
  }

  const actorName = isEmployeeCreator ? employee.name : (req.user?.name ?? "Admin");
  const resolvedSource = isEmployeeCreator
    ? (body.source && body.source !== "Manual" ? body.source : "EMPLOYEE_MANUAL")
    : (body.source || "Manual");

  // Never allow Employee payload to spoof creator, assignee, clientId, or Admin-only internalRemarks/budget.
  if (isEmployeeCreator) {
    delete body.clientId;
    delete body.assignedEmployeeId;
    delete body.internalRemarks;
    delete body.budget;
    delete body.createdBy;
    delete body.createdByEmployeeId;
    delete body.creationSource;
  }

  let lead;
  try {
    lead = await Lead.create({
      ...body,
      phone,
      alternatePhone,
      clientId: client._id,
      clientName: body.clientName || body.company || client.company || client.name,
      company: body.company || body.clientName || client.company,
      email: body.email || client.email,
      source: resolvedSource,
      creationSource: isEmployeeCreator ? "EMPLOYEE_MANUAL" : "ADMIN_MANUAL",
      createdBy: req.user._id,
      createdByEmployeeId: isEmployeeCreator ? employee._id : undefined,
      createdByName: actorName,
      createdByRole: req.user.role,
      assignedEmployeeId: employee?._id,
      assignedDate: employee ? new Date() : undefined,
      assignedBy: employee ? req.user._id : undefined,
      assignedByName: employee ? actorName : undefined,
      reassignmentHistory: employee
        ? [
            {
              fromEmployeeId: null,
              fromEmployeeName: "",
              toEmployeeId: employee._id,
              toEmployeeName: employee.name,
              reassignedBy: req.user._id,
              reassignedByName: actorName,
              reason: "Assigned on lead creation",
              timestamp: new Date(),
            },
          ]
        : [],
      status: employee ? "Assigned" : "New",
      deadline: body.deadline ? new Date(body.deadline) : undefined,
      enquiryDate: body.enquiryDate ? new Date(body.enquiryDate) : new Date(),
      submissionKey: scopedSubmissionKey,
      activity: [
        {
          label: isEmployeeCreator ? "Lead Created by Employee" : "Lead Created",
          actor: actorName,
          description: isEmployeeCreator ? `Added manually by ${employee.name}` : undefined,
          timestamp: new Date(),
        },
        ...(body.quality
          ? [{ label: `Quality set to ${body.quality}`, actor: actorName, timestamp: new Date() }]
          : []),
        ...(employee
          ? [{ label: `Assigned to ${employee.name}`, actor: actorName, timestamp: new Date() }]
          : []),
      ],
      qualityHistory: body.quality
        ? [
            {
              fromQuality: null,
              toQuality: body.quality,
              actor: actorName,
              actorId: req.user?._id,
              actorRole: req.user?.role,
              timestamp: new Date(),
            },
          ]
        : [],
    });
  } catch (err) {
    if (scopedSubmissionKey && err?.code === 11000 && err.keyPattern?.submissionKey) {
      const previous = await Lead.findOne({ submissionKey: scopedSubmissionKey }).select("+submissionKey");
      if (previous) return sendSuccess(res, leadResponseForUser(previous, req.user));
    }
    throw err;
  }

  await recalcClientStats(client._id);
  emitEvent("lead:new", leadResponse(lead));

  if (isEmployeeCreator) {
    await notifyOnce(`lead-created-by-emp:${lead._id}`, {
      title: "Employee added a new lead",
      description: `${employee.name} added ${lead.clientName} (${lead.service})`,
      category: "Work",
      href: `/master-admin/leads/${lead.code}`,
    });
  } else if (employee) {
    await Promise.all([
      notifyWork("Lead assigned", `${lead.requirement} assigned to ${employee.name}`, `/master-admin/leads/${lead.code}`),
      notifyEmployee(employee._id, {
        title: "New lead assigned to you",
        description: `${lead.clientName}: ${lead.requirement}`,
        href: `/employee/leads/${lead.code}`,
      }),
    ]);
  }

  return sendCreated(
    res,
    leadResponseForUser(lead, req.user),
    warnings.length ? { warnings } : undefined
  );
});

/** PATCH /api/leads/:id — Admin full edit; assigned Employee limited to safe customer/requirement fields. */
export const updateLead = asyncHandler(async (req, res) => {
  const lead = await Lead.findOne(byIdOrCode(req.params.id));
  if (!lead) throw ApiError.notFound("Lead not found");
  if (!canEmployeeAccessLead(req.user, lead)) throw ApiError.notFound("Lead not found");

  let parsedBody;
  try {
    parsedBody = req.user?.role === "EMPLOYEE"
      ? leadSchemas.employeeUpdate.parse(req.body ?? {})
      : leadSchemas.update.parse(req.body ?? {});
  } catch (err) {
    if (err?.issues) {
      const details = err.issues.map((i) => ({ field: i.path.join("."), message: i.message }));
      throw ApiError.unprocessable("Validation failed", details);
    }
    throw err;
  }

  const previousStatus = lead.status;
  const previousQuality = lead.quality ?? null;
  const { deadline, enquiryDate, alternatePhone, quality, ...fields } = parsedBody;
  Object.assign(lead, fields);
  if (deadline !== undefined) lead.deadline = deadline ? new Date(deadline) : undefined;
  if (enquiryDate !== undefined) lead.enquiryDate = enquiryDate ? new Date(enquiryDate) : undefined;
  if (alternatePhone !== undefined) lead.alternatePhone = alternatePhone ? normalisePhone(alternatePhone) : undefined;
  if (quality !== undefined) lead.quality = quality ?? undefined;

  const actor = req.user?.name ?? (req.user?.role === "EMPLOYEE" ? "Employee" : "Admin");
  if (quality !== undefined && (quality ?? null) !== previousQuality) {
    const nextQuality = quality ?? null;
    lead.qualityHistory.push({
      fromQuality: previousQuality,
      toQuality: nextQuality,
      actor,
      actorId: req.user?._id,
      actorRole: req.user?.role,
      timestamp: new Date(),
    });
    lead.log(`Quality changed to ${nextQuality ?? "Unclassified"}`, actor);
  }
  if (parsedBody.status && parsedBody.status !== previousStatus) {
    lead.log(`Status changed to ${parsedBody.status}`, actor);
  } else if (quality === undefined || (quality ?? null) === previousQuality) {
    lead.log("Lead updated", actor);
  }

  await lead.save();
  return sendSuccess(res, leadResponseForUser(lead, req.user));
});

/** POST /api/leads/:id/assign — updates Sales owner while preserving original creator attribution. */
export const assignLead = asyncHandler(async (req, res) => {
  const [lead, employee] = await Promise.all([
    Lead.findOne(byIdOrCode(req.params.id)),
    Employee.findById(req.body.employeeId),
  ]);

  if (!lead) throw ApiError.notFound("Lead not found");
  if (!employee) throw ApiError.badRequest("Employee not found");
  if (!employee.isActive) throw ApiError.badRequest("This employee is deactivated");

  const previousEmployeeId = lead.assignedEmployeeId;
  const assignmentChanged = String(previousEmployeeId ?? "") !== String(employee._id);
  if (!assignmentChanged) return sendSuccess(res, leadResponse(lead));

  const previousEmployee = previousEmployeeId
    ? await Employee.findById(previousEmployeeId).select("name").lean()
    : null;
  const actorName = req.user?.name ?? "Admin";
  const reason = req.body.reason?.trim() || "";

  lead.reassignmentHistory.push({
    fromEmployeeId: previousEmployeeId ?? null,
    fromEmployeeName: previousEmployee?.name ?? "",
    toEmployeeId: employee._id,
    toEmployeeName: employee.name,
    reassignedBy: req.user?._id,
    reassignedByName: actorName,
    reason,
    timestamp: new Date(),
  });
  lead.assignedEmployeeId = employee._id;
  lead.assignedDate = new Date();
  lead.assignedBy = req.user?._id;
  lead.assignedByName = actorName;
  if (lead.status === "New") lead.status = "Assigned";
  lead.log(
    previousEmployeeId ? `Reassigned from ${previousEmployee?.name ?? "previous owner"} to ${employee.name}` : `Assigned to ${employee.name}`,
    actorName,
    reason || undefined
  );
  await lead.save();

  await reassignActiveLeadVisits(lead, employee, req.user);

  await Promise.all([
    notifyWork(
      "Lead assigned",
      `${lead.requirement} assigned to ${employee.name}`,
      `/master-admin/leads/${lead.code}`
    ),
    notifyEmployee(employee._id, {
      title: previousEmployeeId ? "Lead reassigned to you" : "New lead assigned to you",
      description: `${lead.clientName}: ${lead.requirement}`,
      href: `/employee/leads/${lead.code}`,
    }),
    previousEmployeeId
      ? notifyEmployee(previousEmployeeId, {
          title: "Lead reassigned",
          description: `${lead.code} was reassigned to ${employee.name}.`,
        })
      : null,
  ]);
  upsertLeadConversation(lead, req.user?._id).catch(() => {});
  emitEvent("lead:updated", leadResponse(lead));

  return sendSuccess(res, leadResponse(lead));
});

/** PATCH /api/leads/:id/status */
export const updateLeadStatus = asyncHandler(async (req, res) => {
  const lead = await Lead.findOne(byIdOrCode(req.params.id));
  if (!lead) throw ApiError.notFound("Lead not found");
  if (!canEmployeeAccessLead(req.user, lead)) throw ApiError.notFound("Lead not found");
  if (req.user?.role === "EMPLOYEE") {
    if (["Approved", "Completed"].includes(lead.status)) {
      throw ApiError.conflict("This lead has already been finalized by Admin");
    }
    if (!["In Progress", "Submitted"].includes(req.body.status)) {
      throw ApiError.forbidden("Employees may only move their assigned leads to In Progress or Submitted");
    }
  }

  lead.status = req.body.status;
  lead.log(`Status changed to ${req.body.status}`, req.user?.name ?? "Admin");
  await lead.save();

  emitEvent("lead:updated", leadResponse(lead));
  return sendSuccess(res, leadResponseForUser(lead, req.user));
});

/** PATCH /api/leads/:id/quality — independent of workflow status. */
export const updateLeadQuality = asyncHandler(async (req, res) => {
  const lead = await Lead.findOne(byIdOrCode(req.params.id));
  if (!lead) throw ApiError.notFound("Lead not found");
  if (!canEmployeeAccessLead(req.user, lead)) throw ApiError.notFound("Lead not found");
  if (req.user?.role === "EMPLOYEE" && !req.user.employee?.isActive) {
    throw ApiError.forbidden("An active employee account is required");
  }

  const nextQuality = req.body.quality;
  const previousQuality = lead.quality ?? null;
  if (previousQuality === nextQuality) {
    return sendSuccess(res, leadResponseForUser(lead, req.user));
  }

  const actor = req.user?.name ?? (req.user?.role === "EMPLOYEE" ? "Employee" : "Admin");
  const now = new Date();
  const reason = req.body.reason?.trim() || undefined;
  const ownershipFilter = req.user?.role === "EMPLOYEE"
    ? { assignedEmployeeId: req.user.employee?._id ?? req.user.employee }
    : {};
  const qualityCondition = previousQuality === null ? { $in: [null] } : previousQuality;

  const updated = await Lead.findOneAndUpdate(
    { _id: lead._id, ...ownershipFilter, quality: qualityCondition },
    {
      $set: { quality: nextQuality },
      $push: {
        qualityHistory: {
          fromQuality: previousQuality,
          toQuality: nextQuality,
          actor,
          actorId: req.user?._id,
          actorRole: req.user?.role,
          reason,
          timestamp: now,
        },
        activity: {
          label: `Quality changed from ${previousQuality ?? "Unclassified"} to ${nextQuality}`,
          actor,
          description: reason,
          timestamp: now,
        },
      },
    },
    { new: true, runValidators: true }
  );
  if (!updated) throw ApiError.conflict("Lead quality was updated concurrently; please retry");

  emitEvent("lead:updated", leadResponse(updated));
  return sendSuccess(res, leadResponseForUser(updated, req.user));
});

/** DELETE /api/leads/:id */
export const deleteLead = asyncHandler(async (req, res) => {
  const lead = await Lead.findOne(byIdOrCode(req.params.id));
  if (!lead) throw ApiError.notFound("Lead not found");
  if (await LeadFollowUp.exists({ leadId: lead._id })) {
    throw ApiError.conflict("This lead has permanent follow-up history and cannot be deleted");
  }
  if (await LeadVisit.exists({ leadId: lead._id })) {
    throw ApiError.conflict("This lead has permanent customer visit history and cannot be deleted");
  }
  await lead.deleteOne();

  await recalcClientStats(lead.clientId);
  return sendSuccess(res, { id: String(lead._id), deleted: true });
});

/** POST /api/leads/:id/deal-closure/request — Assigned sales employee requests deal closure (e.g., after customer rejection). */
export const requestLeadDealClosure = asyncHandler(async (req, res) => {
  const lead = await Lead.findOne(byIdOrCode(req.params.id));
  if (!lead) throw ApiError.notFound("Lead not found");

  const isEmployee = req.user?.role === "EMPLOYEE";
  if (isEmployee && !canEmployeeAccessLead(req.user, lead)) {
    throw ApiError.notFound("Lead not found");
  }
  if (!isEmployee && req.user?.role !== "ADMIN" && req.user?.role !== "MASTER_ADMIN") {
    throw ApiError.forbidden("Not authorized to request deal closure");
  }
  if (lead.dealStatus === "CLOSED_LOST") {
    throw ApiError.conflict("This lead deal is already closed lost");
  }
  if (lead.dealStatus === "WON") {
    throw ApiError.conflict("Won deals cannot be closed as lost");
  }

  let quotationNumber = "";
  let quotationId;
  if (req.body.quotationId) {
    const { Quotation } = await import("../models/Quotation.js");
    const quote = await Quotation.findOne({ _id: req.body.quotationId, leadId: lead._id }).select("quotationNumber");
    if (!quote) throw ApiError.badRequest("Selected quotation does not belong to this lead");
    quotationId = quote._id;
    quotationNumber = quote.quotationNumber;
  }

  const now = new Date();
  lead.dealStatus = "CLOSURE_REQUESTED";
  lead.dealClosureRequest = {
    status: "REQUESTED",
    reasonCategory: req.body.reasonCategory,
    reason: req.body.reason.trim(),
    quotationId,
    quotationNumber,
    requestedBy: req.user._id,
    requestedByEmployeeId: req.user?.employee?._id ?? req.user?.employee,
    requestedByName: req.user?.name ?? "Team Member",
    requestedAt: now,
  };
  lead.log(
    "Deal closure requested",
    req.user?.name,
    `${req.body.reasonCategory}: ${req.body.reason.trim()}${quotationNumber ? ` (${quotationNumber})` : ""}`
  );
  await lead.save();

  await notifyOnce(`lead:${lead._id}:closure-requested:${now.getTime()}`, {
    title: "Deal closure requested",
    description: `${lead.code || lead.clientName} · ${req.body.reasonCategory}${quotationNumber ? ` (${quotationNumber})` : ""}`,
    category: "Work",
    href: `/master-admin/leads/${lead._id}`,
  });

  return sendSuccess(res, leadResponseForUser(lead, req.user));
});

/** POST /api/leads/:id/deal-closure/review — Admin approves closure (Closed Lost) or rejects closure & requests follow-up. */
export const reviewLeadDealClosure = asyncHandler(async (req, res) => {
  const lead = await Lead.findOne(byIdOrCode(req.params.id));
  if (!lead) throw ApiError.notFound("Lead not found");
  if (lead.dealStatus !== "CLOSURE_REQUESTED" || lead.dealClosureRequest?.status !== "REQUESTED") {
    throw ApiError.conflict("No pending deal closure request exists for this lead");
  }

  const now = new Date();
  const note = req.body.note?.trim() || "";
  const approved = req.body.action === "APPROVE";

  lead.dealStatus = approved ? "CLOSED_LOST" : "OPEN";
  lead.dealClosureRequest.status = approved ? "APPROVED" : "REJECTED";
  lead.dealClosureRequest.reviewedBy = req.user._id;
  lead.dealClosureRequest.reviewedByName = req.user?.name ?? "Master Admin";
  lead.dealClosureRequest.reviewedAt = now;
  lead.dealClosureRequest.reviewNote = note;
  if (approved) {
    lead.followUpsClosed = true;
    lead.followUpsClosedAt = now;
    lead.followUpsClosedBy = req.user._id;
  }
  lead.log(
    approved ? "Deal closure approved (Closed Lost)" : "Deal closure rejected — follow-up requested",
    req.user?.name,
    note || lead.dealClosureRequest.reason
  );
  await lead.save();

  if (lead.assignedEmployeeId) {
    await notifyEmployee(lead.assignedEmployeeId, {
      title: approved ? "Deal closure approved" : "Deal closure rejected — continue follow-up",
      description: `${lead.code || lead.clientName}${note ? `: ${note.slice(0, 120)}` : ""}`,
      category: "Work",
      href: `/employee/leads/${lead.code || lead._id}`,
    });
  }

  return sendSuccess(res, leadResponseForUser(lead, req.user));
});

/** POST /api/leads/:id/deal-closure/reopen — Admin reopens a Closed Lost deal. */
export const reopenLeadDeal = asyncHandler(async (req, res) => {
  const lead = await Lead.findOne(byIdOrCode(req.params.id));
  if (!lead) throw ApiError.notFound("Lead not found");
  if (lead.dealStatus !== "CLOSED_LOST") {
    throw ApiError.conflict("Only closed-lost leads can be reopened");
  }
  const note = req.body.note?.trim() || "";
  lead.dealStatus = "OPEN";
  lead.followUpsClosed = false;
  if (lead.dealClosureRequest) {
    lead.dealClosureRequest.reviewNote = [lead.dealClosureRequest.reviewNote, note ? `Reopened: ${note}` : "Reopened by Master Admin"].filter(Boolean).join(" · ");
  }
  lead.log("Deal reopened by Master Admin", req.user?.name, note || "Lead reopened for active follow-ups and quotations");
  await lead.save();

  if (lead.assignedEmployeeId) {
    await notifyEmployee(lead.assignedEmployeeId, {
      title: "Closed deal reopened",
      description: `${lead.code || lead.clientName} was reopened for follow-ups and quotations.`,
      category: "Work",
      href: `/employee/leads/${lead.code || lead._id}`,
    });
  }
  return sendSuccess(res, leadResponseForUser(lead, req.user));
});
