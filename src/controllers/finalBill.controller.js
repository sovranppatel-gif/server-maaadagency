import fs from "node:fs/promises";
import { Client } from "../models/Client.js";
import { Counter } from "../models/Counter.js";
import { Employee } from "../models/Employee.js";
import { FileAsset } from "../models/FileAsset.js";
import { FinalBill } from "../models/FinalBill.js";
import { PaymentRecord } from "../models/PaymentRecord.js";
import { Quotation } from "../models/Quotation.js";
import { Setting } from "../models/Setting.js";
import { Work } from "../models/Work.js";
import { enqueueEmailJob } from "../services/emailQueue.service.js";
import { getEmailProviderStatus } from "../services/emailProvider.service.js";
import { formatCurrencyINR } from "../services/emailTemplate.service.js";
import { generateFinalBillPdf } from "../services/finalBillPdf.service.js";
import { notify, notifyEmployee } from "../services/notification.service.js";
import { calculateQuotationTotals } from "../services/quotationMath.js";
import { BILLING_SETTINGS_KEY, loadAgencyBillingDetails, resolveBillingLogoPath } from "../services/billingSettings.service.js";
import { calculatePaymentRecordAmounts } from "../services/financialCalculation.service.js";
import { quoteMilestoneFilter } from "../services/paymentSchedule.service.js";
import { computeVerifiedPaymentSnapshot } from "../services/finalBillPaymentSnapshot.service.js";
import { ApiError } from "../utils/ApiError.js";
import { sendCreated, sendSuccess } from "../utils/apiResponse.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { buildMeta, byIdOrCode, escapeRegex, getPagination } from "../utils/query.js";
import { q } from "../middleware/validate.js";

async function resolveWorkAccess(req, workIdOrCode) {
  const work = await Work.findOne(byIdOrCode(workIdOrCode));
  if (!work) throw ApiError.notFound("Work order not found");
  if (req.user.role === "MASTER_ADMIN" || req.user.role === "ADMIN") {
    return { work, accessLevel: "ADMIN", employee: null };
  }
  const empId = req.user.employee?._id || req.user.employee;
  const emp = empId
    ? await Employee.findById(empId)
    : await Employee.findOne({ loginAccountId: req.user._id });
  if (!emp) throw ApiError.forbidden("Employee profile required");
  if (String(work.employeeId || "") === String(emp._id)) {
    return { work, accessLevel: "EXECUTION", employee: emp };
  }
  if (String(work.salesEmployeeId || "") === String(emp._id) && emp.department === "Sales") {
    return { work, accessLevel: "SALES_READONLY", employee: emp };
  }
  throw ApiError.forbidden("You do not have access to this work order");
}

function buildTotalsWithTaxSplit(lineItems, taxMode) {
  const { lineItems: priced, totals } = calculateQuotationTotals(lineItems);
  const taxPaise = Number(totals.taxPaise || 0);
  let cgstPaise = 0;
  let sgstPaise = 0;
  let igstPaise = 0;
  if (taxMode === "CGST_SGST" && taxPaise > 0) {
    cgstPaise = Math.floor(taxPaise / 2);
    sgstPaise = taxPaise - cgstPaise;
  } else if (taxMode === "IGST" && taxPaise > 0) {
    igstPaise = taxPaise;
  }
  return {
    lineItems: priced,
    totals: {
      ...totals,
      cgstPaise,
      sgstPaise,
      igstPaise,
    },
  };
}

function billCreditNotesPaise(bill) {
  return (bill.creditNotes || []).reduce((total, note) => total + Number(note.amountPaise || 0), 0);
}

function paymentBelongsToWork(record, work) {
  if (String(record.workId || "") === String(work._id)) return true;
  if (record.workId || !work.quotationId || String(record.quotationId || "") !== String(work.quotationId)) return false;
  return record.quotationVersion == null || work.quotationVersion == null ||
    Number(record.quotationVersion) === Number(work.quotationVersion);
}

function buildInvoicePaymentState(bill, work, records) {
  let verifiedPaidPaise = 0;
  let overdueAmountPaise = 0;
  const paymentReferences = [];
  const now = new Date();
  for (const record of records.filter((entry) => paymentBelongsToWork(entry, work) && entry.status !== "CANCELLED")) {
    const amounts = calculatePaymentRecordAmounts(record, now);
    verifiedPaidPaise += amounts.verifiedReceivedPaise;
    const dueDate = record.dueDate ? new Date(record.dueDate) : null;
    if (amounts.remainingPaise > 0 && dueDate && !Number.isNaN(dueDate.getTime()) && dueDate < now) {
      overdueAmountPaise += amounts.remainingPaise;
    }
    if (amounts.legacyVerifiedPaise > 0) {
      paymentReferences.push({
        paymentCode: record.code,
        method: record.paymentMethod,
        referenceId: record.referenceId || "Verified",
        amountPaise: amounts.legacyVerifiedPaise,
        paymentDate: record.paymentDate,
      });
    }
    for (const transaction of (record.transactions || []).filter((entry) => entry.verificationStatus === "VERIFIED")) {
      paymentReferences.push({
        paymentCode: record.code,
        method: transaction.paymentMethod || record.paymentMethod,
        referenceId: transaction.referenceId || (transaction.entryType === "REVERSAL" ? "Reversed" : "Verified"),
        amountPaise: transaction.entryType === "REVERSAL" ? -Number(transaction.amountPaise || 0) : Number(transaction.amountPaise || 0),
        paymentDate: transaction.paymentDate || record.paymentDate,
      });
    }
  }
  const creditNotesPaise = billCreditNotesPaise(bill);
  const adjustedTotalPaise = Math.max(0, Number(bill.totals?.grandTotalPaise || 0) - creditNotesPaise);
  const outstandingBalancePaise = Math.max(0, adjustedTotalPaise - verifiedPaidPaise);
  const paymentStatusLabel = outstandingBalancePaise === 0 && Number(bill.totals?.grandTotalPaise || 0) > 0
    ? "FULLY_PAID"
    : verifiedPaidPaise > 0
      ? "PARTIALLY_PAID"
      : "UNPAID";
  const { _id, ...billData } = bill;
  return {
    id: String(_id),
    ...billData,
    verifiedPaidPaise,
    creditNotesPaise,
    adjustedTotalPaise,
    outstandingBalancePaise,
    paymentStatusLabel,
    overdueAmountPaise,
    paymentReferences,
  };
}

async function loadInvoicePaymentState(bill) {
  const work = await Work.findById(bill.workId).select("_id quotationId quotationVersion").lean();
  if (!work) {
    const { _id, ...billData } = bill;
    return { id: String(_id), ...billData, workMissing: true };
  }
  const quotationMilestones = quoteMilestoneFilter(work);
  const records = await PaymentRecord.find({
    status: { $ne: "CANCELLED" },
    $or: [{ workId: work._id }, ...(quotationMilestones ? [quotationMilestones] : [])],
  }).lean();
  return buildInvoicePaymentState(bill, work, records);
}

export const listFinalBills = asyncHandler(async (req, res) => {
  const query = q(req);
  const { page, limit, skip } = getPagination(query, { defaultLimit: 25 });
  const filter = {};
  if (query.clientId) filter.clientId = query.clientId;
  if (query.status) filter.status = query.status;
  if (query.paymentStatus) filter.paymentStatusLabel = query.paymentStatus;
  if (query.from || query.to) {
    filter.issueDate = {};
    if (query.from) filter.issueDate.$gte = new Date(`${query.from}T00:00:00.000Z`);
    if (query.to) filter.issueDate.$lte = new Date(`${query.to}T23:59:59.999Z`);
  }
  if (query.search) {
    const search = new RegExp(escapeRegex(query.search), "i");
    filter.$or = [
      { code: search },
      { invoiceNumber: search },
      { clientName: search },
      { workCode: search },
      { quotationNumber: search },
    ];
  }

  const [bills, total, summary] = await Promise.all([
    FinalBill.find(filter).sort({ issueDate: -1, createdAt: -1 }).skip(skip).limit(limit).lean(),
    FinalBill.countDocuments(filter),
    FinalBill.aggregate([
      { $match: { status: { $ne: "CANCELLED" }, ...(query.clientId ? { clientId: query.clientId } : {}) } },
      {
        $group: {
          _id: null,
          totalInvoices: { $sum: 1 },
          pendingApproval: { $sum: { $cond: [{ $eq: ["$status", "PENDING_APPROVAL"] }, 1, 0] } },
          issuedInvoices: { $sum: { $cond: [{ $in: ["$status", ["ISSUED", "SENT"]] }, 1, 0] } },
          invoiceValuePaise: { $sum: "$totals.grandTotalPaise" },
          verifiedPaidPaise: { $sum: "$verifiedPaidPaise" },
          outstandingBalancePaise: { $sum: "$outstandingBalancePaise" },
        },
      },
    ]),
  ]);
  const enriched = await Promise.all(bills.map((bill) => loadInvoicePaymentState(bill)));
  const overview = summary[0] || {
    totalInvoices: 0,
    pendingApproval: 0,
    issuedInvoices: 0,
    invoiceValuePaise: 0,
    verifiedPaidPaise: 0,
    outstandingBalancePaise: 0,
  };
  return sendSuccess(res, { items: enriched, summary: overview }, { meta: buildMeta({ page, limit, total }) });
});

export const getFinalBill = asyncHandler(async (req, res) => {
  const bill = await FinalBill.findOne({
    $or: [byIdOrCode(req.params.id), { invoiceNumber: String(req.params.id).toUpperCase() }],
  }).lean();
  if (!bill) throw ApiError.notFound("Invoice not found");
  const [invoice, work, client, quotation] = await Promise.all([
    loadInvoicePaymentState(bill),
    Work.findById(bill.workId).select("code title service status deadline employeeId salesEmployeeId").lean(),
    Client.findById(bill.clientId).select("name company email phone billingAddress").lean(),
    bill.quotationId ? Quotation.findById(bill.quotationId).select("quotationNumber version status").lean() : null,
  ]);
  const paymentRecords = await PaymentRecord.find({
    status: { $ne: "CANCELLED" },
    $or: [
      { workId: bill.workId },
      ...(work && quoteMilestoneFilter({ ...work, _id: bill.workId, quotationId: bill.quotationId, quotationVersion: bill.quotationVersion })
        ? [quoteMilestoneFilter({ ...work, _id: bill.workId, quotationId: bill.quotationId, quotationVersion: bill.quotationVersion })]
        : []),
    ],
  }).sort({ createdAt: -1 }).lean();
  return sendSuccess(res, {
    invoice,
    work,
    client,
    quotation,
    paymentHistory: paymentRecords.map((record) => ({
      id: String(record._id),
      code: record.code,
      milestone: record.paymentMilestone,
      amountDuePaise: record.amountDuePaise,
      dueDate: record.dueDate,
      transactions: record.transactions,
      auditHistory: record.auditHistory,
    })),
  });
});

function createBillSnapshot(bill) {
  return {
    version: bill.version,
    status: bill.status,
    invoiceNumber: bill.invoiceNumber || "",
    issueDate: bill.issueDate,
    servicePeriod: bill.servicePeriod || "",
    paymentTerms: bill.paymentTerms || "",
    taxMode: bill.taxMode,
    agencyDetails: bill.agencyDetails,
    customerDetails: bill.customerDetails,
    lineItems: bill.lineItems,
    totals: bill.totals,
    verifiedPaidPaise: bill.verifiedPaidPaise,
    outstandingBalancePaise: bill.outstandingBalancePaise,
    paymentReferences: bill.paymentReferences,
    approvedByName: bill.approvedByName || "",
    approvedAt: bill.approvedAt,
    issuedByName: bill.issuedByName || "",
    issuedAt: bill.issuedAt,
    snapshottedAt: new Date(),
  };
}

/** GET /api/bills/billing-settings */
export const getBillingSettings = asyncHandler(async (req, res) => {
  if (req.user.role !== "MASTER_ADMIN") throw ApiError.forbidden("Billing settings are restricted to Master Admin");
  const { details, missingTaxFields } = await loadAgencyBillingDetails();
  return sendSuccess(res, { settings: details, missingTaxFields });
});

/** PATCH /api/bills/billing-settings — Master Admin configures agency legal & GSTIN info. */
export const updateBillingSettings = asyncHandler(async (req, res) => {
  const current = (await Setting.get(BILLING_SETTINGS_KEY, {})) || {};
  const next = { ...current, ...req.body };
  await Setting.put(BILLING_SETTINGS_KEY, next);
  const { details, missingTaxFields } = await loadAgencyBillingDetails();
  return sendSuccess(res, { settings: details, missingTaxFields });
});

export const uploadBillingLogo = asyncHandler(async (req, res) => {
  if (!req.file) throw ApiError.badRequest("A PNG or JPEG logo file is required");
  if (!["image/png", "image/jpeg"].includes(req.file.mimetype)) {
    await fs.unlink(req.file.path);
    throw ApiError.badRequest("Billing logo must be a PNG or JPEG image");
  }
  const asset = new FileAsset({
    name: req.file.originalname.split(/[\\/]/).pop().slice(0, 120) || "billing-logo",
    storedName: req.file.filename,
    url: "",
    type: "image",
    category: "Documents",
    size: `${Math.max(1, Math.round(req.file.size / 1024))} KB`,
    bytes: req.file.size,
    mimeType: req.file.mimetype,
    isPublic: true,
    uploadedBy: req.user.name || "Master Admin",
    uploadedById: req.user._id,
  });
  asset.url = `/api/files/${String(asset._id)}/download`;
  await asset.save();
  const current = (await Setting.get(BILLING_SETTINGS_KEY, {})) || {};
  await Setting.put(BILLING_SETTINGS_KEY, { ...current, logoAssetId: asset._id }, req.user._id);
  const { details, missingTaxFields } = await loadAgencyBillingDetails();
  return sendCreated(res, { settings: details, missingTaxFields });
});

/** GET /api/bills/work/:workId — Load existing active bill OR auto-filled draft suggestion. */
export const getWorkBill = asyncHandler(async (req, res) => {
  const { work, accessLevel } = await resolveWorkAccess(req, req.params.workId);
  if (accessLevel === "EXECUTION") {
    throw ApiError.forbidden("Billing details are not available to execution employees");
  }
  const [{ details: agencyDetails, missingTaxFields }, quote, client] = await Promise.all([
    loadAgencyBillingDetails(),
    work.quotationId ? Quotation.findById(work.quotationId).lean() : null,
    work.clientId ? Client.findById(work.clientId).lean() : null,
  ]);

  let bill = await FinalBill.findOne({ workId: work._id, status: { $ne: "CANCELLED" } });
  if (bill) {
    // Re-sync verified payment snapshot without silently mutating issued line items
    const pmtSnap = await computeVerifiedPaymentSnapshot(
      work._id,
      bill.totals?.grandTotalPaise || 0,
      bill.creditNotes
    );
    if (
      bill.verifiedPaidPaise !== pmtSnap.verifiedPaidPaise ||
      bill.outstandingBalancePaise !== pmtSnap.outstandingBalancePaise
    ) {
      bill.verifiedPaidPaise = pmtSnap.verifiedPaidPaise;
      bill.outstandingBalancePaise = pmtSnap.outstandingBalancePaise;
      bill.paymentStatusLabel = pmtSnap.paymentStatusLabel;
      bill.paymentReferences = pmtSnap.references;
      await bill.save();
    }
    return sendSuccess(res, {
      accessLevel,
      bill: bill.toJSON(),
      missingTaxFields,
      suggestedDraft: null,
    });
  }

  // Build auto-filled draft suggestion from accepted Quotation + Work
  const quoteItems = Array.isArray(quote?.lineItems) && quote.lineItems.length > 0
    ? quote.lineItems.map((i) => ({
        serviceId: i.serviceId,
        serviceName: i.serviceName,
        description: i.description || "",
        quantityMilli: i.quantityMilli || 1000,
        unit: i.unit || "Unit",
        unitRatePaise: i.unitRatePaise || 0,
        discountBps: i.discountBps || 0,
        taxRateBps: i.taxRateBps || 0,
        subtotalPaise: i.subtotalPaise || 0,
        discountPaise: i.discountPaise || 0,
        taxPaise: i.taxPaise || 0,
        totalPaise: i.totalPaise || 0,
      }))
    : [
        {
          serviceName: work.service || work.title,
          description: work.scope || work.description || "",
          quantityMilli: 1000,
          unit: "Project",
          unitRatePaise: Number(work.acceptedAmountPaise || 0),
          discountBps: 0,
          taxRateBps: 0,
        },
      ];

  const priced = buildTotalsWithTaxSplit(quoteItems, "CGST_SGST");
  const pmtSnap = await computeVerifiedPaymentSnapshot(work._id, priced.totals.grandTotalPaise);

  return sendSuccess(res, {
    accessLevel,
    bill: null,
    missingTaxFields,
    suggestedDraft: {
      workId: String(work._id),
      workCode: work.code || "",
      quotationNumber: quote?.quotationNumber || work.quotationNumber || "",
      quotationVersion: quote?.version || work.quotationVersion || 1,
      taxMode: "CGST_SGST",
      servicePeriod: "",
      paymentTerms: agencyDetails.defaultPaymentTerms,
      agencyDetails,
      customerDetails: {
        name: quote?.clientDetails?.name || client?.name || work.clientName,
        company: quote?.clientDetails?.company || client?.company || "",
        billingAddress: "",
        gstin: "",
        email: quote?.clientDetails?.email || client?.email || "",
        phone: quote?.clientDetails?.phone || client?.phoneDisplay || client?.phone || "",
      },
      lineItems: priced.lineItems,
      totals: priced.totals,
      ...pmtSnap,
    },
  });
});

/** POST /api/bills — Create or update DRAFT / CHANGES_REQUESTED Final Bill. */
export const upsertFinalBill = asyncHandler(async (req, res) => {
  const { work, accessLevel } = await resolveWorkAccess(req, req.body.workId);
  if (accessLevel === "EXECUTION") {
    throw ApiError.forbidden("Execution employees cannot create or modify final bills");
  }
  if (accessLevel === "SALES_READONLY") {
    throw ApiError.forbidden("Sales employees cannot create or modify work final bills");
  }

  const [{ details: agencyDetails }, quote, client] = await Promise.all([
    loadAgencyBillingDetails(),
    work.quotationId ? Quotation.findById(work.quotationId).lean() : null,
    work.clientId ? Client.findById(work.clientId).lean() : null,
  ]);

  let bill = await FinalBill.findOne({ workId: work._id, status: { $ne: "CANCELLED" } });
  if (bill && !["DRAFT", "CHANGES_REQUESTED"].includes(bill.status)) {
    throw ApiError.conflict(`Final bill cannot be edited while in ${bill.status} status`);
  }

  const priced = buildTotalsWithTaxSplit(req.body.lineItems, req.body.taxMode);
  const pmtSnap = await computeVerifiedPaymentSnapshot(work._id, priced.totals.grandTotalPaise);
  const customerDetails = {
    name: quote?.clientDetails?.name || client?.name || work.clientName,
    company: quote?.clientDetails?.company || client?.company || "",
    billingAddress: req.body.customerBillingAddress || "",
    gstin: req.body.customerGstin || "",
    email: quote?.clientDetails?.email || client?.email || "",
    phone: quote?.clientDetails?.phone || client?.phoneDisplay || client?.phone || "",
  };

  const actor = req.user.name || "Team Member";
  if (!bill) {
    bill = await FinalBill.create({
      workId: work._id,
      workCode: work.code || "",
      quotationId: work.quotationId,
      quotationNumber: quote?.quotationNumber || work.quotationNumber || "",
      quotationVersion: quote?.version || work.quotationVersion,
      clientId: work.clientId,
      clientName: work.clientName,
      salesEmployeeId: work.salesEmployeeId,
      executionEmployeeId: work.employeeId,
      issueDate: req.body.issueDate ? new Date(req.body.issueDate) : new Date(),
      servicePeriod: req.body.servicePeriod || "",
      paymentTerms: req.body.paymentTerms || agencyDetails.defaultPaymentTerms,
      notes: req.body.notes || "",
      taxMode: req.body.taxMode,
      agencyDetails,
      customerDetails,
      lineItems: priced.lineItems,
      totals: priced.totals,
      verifiedPaidPaise: pmtSnap.verifiedPaidPaise,
      outstandingBalancePaise: pmtSnap.outstandingBalancePaise,
      paymentStatusLabel: pmtSnap.paymentStatusLabel,
      paymentReferences: pmtSnap.references,
      status: "DRAFT",
      history: [
        {
          action: "DRAFT_CREATED",
          fromStatus: "NONE",
          toStatus: "DRAFT",
          actorId: req.user._id,
          actorName: actor,
          actorRole: req.user.role,
          note: `Prepared for ${work.code}`,
        },
      ],
    });
  } else {
    bill.issueDate = req.body.issueDate ? new Date(req.body.issueDate) : bill.issueDate;
    bill.servicePeriod = req.body.servicePeriod || "";
    bill.paymentTerms = req.body.paymentTerms || agencyDetails.defaultPaymentTerms;
    bill.notes = req.body.notes || "";
    bill.taxMode = req.body.taxMode;
    bill.agencyDetails = agencyDetails;
    bill.customerDetails = customerDetails;
    bill.lineItems = priced.lineItems;
    bill.totals = priced.totals;
    bill.verifiedPaidPaise = pmtSnap.verifiedPaidPaise;
    bill.outstandingBalancePaise = pmtSnap.outstandingBalancePaise;
    bill.paymentStatusLabel = pmtSnap.paymentStatusLabel;
    bill.paymentReferences = pmtSnap.references;
    bill.history.push({
      action: "DRAFT_UPDATED",
      fromStatus: bill.status,
      toStatus: bill.status,
      actorId: req.user._id,
      actorName: actor,
      actorRole: req.user.role,
    });
    await bill.save();
  }

  return sendSuccess(res, bill.toJSON());
});

/** POST /api/bills/:id/submit — Submit Draft/Revision bill for Master Admin approval. */
export const submitFinalBill = asyncHandler(async (req, res) => {
  const bill = await FinalBill.findOne(byIdOrCode(req.params.id));
  if (!bill) throw ApiError.notFound("Final bill not found");
  const { work, accessLevel } = await resolveWorkAccess(req, bill.workId);
  if (accessLevel === "EXECUTION") throw ApiError.forbidden("Execution employees cannot submit final bills");
  if (accessLevel === "SALES_READONLY") throw ApiError.forbidden("Sales employees cannot submit final bills");

  const idempotencyKey = req.body.idempotencyKey?.trim() || "";
  if (idempotencyKey && bill.history.some((h) => h.idempotencyKey === idempotencyKey)) {
    return sendSuccess(res, bill.toJSON());
  }
  if (!["DRAFT", "CHANGES_REQUESTED"].includes(bill.status)) {
    throw ApiError.conflict(`Cannot submit bill in ${bill.status} status`);
  }

  const prevStatus = bill.status;
  bill.status = "PENDING_APPROVAL";
  bill.submittedBy = req.user._id;
  bill.submittedByName = req.user.name || "Team Member";
  bill.submittedAt = new Date();
  bill.changeRequestNote = "";
  bill.history.push({
    action: "SUBMITTED_FOR_APPROVAL",
    fromStatus: prevStatus,
    toStatus: "PENDING_APPROVAL",
    actorId: req.user._id,
    actorName: req.user.name || "Team Member",
    actorRole: req.user.role,
    idempotencyKey,
  });
  await bill.save();

  await notify({
    title: "Final bill requires approval",
    description: `${req.user.name} submitted ${bill.code} for ${work.code || bill.clientName}`,
    category: "Work",
    href: `/master-admin/work/${work._id}`,
  });

  return sendSuccess(res, bill.toJSON());
});

/** POST /api/bills/:id/approve — Master Admin approves bill & snapshots version. */
export const approveFinalBill = asyncHandler(async (req, res) => {
  const bill = await FinalBill.findOne(byIdOrCode(req.params.id));
  if (!bill) throw ApiError.notFound("Final bill not found");
  if (!["DRAFT", "PENDING_APPROVAL"].includes(bill.status)) {
    throw ApiError.conflict(`Cannot approve bill in ${bill.status} status`);
  }

  const prevStatus = bill.status;
  bill.status = "APPROVED";
  bill.approvedBy = req.user._id;
  bill.approvedByName = req.user.name || "Master Admin";
  bill.approvedAt = new Date();
  bill.versions.push(createBillSnapshot(bill));
  bill.history.push({
    action: "APPROVED",
    fromStatus: prevStatus,
    toStatus: "APPROVED",
    actorId: req.user._id,
    actorName: req.user.name || "Master Admin",
    actorRole: req.user.role,
    note: req.body.note || "",
  });
  await bill.save();

  if (bill.executionEmployeeId) {
    await notifyEmployee(bill.executionEmployeeId, {
      title: "Final bill approved",
      description: `${bill.code} for ${bill.workCode || bill.clientName} was approved by Master Admin.`,
      href: `/employee/tasks/${bill.workCode || bill.workId}`,
    });
  }

  return sendSuccess(res, bill.toJSON());
});

/** POST /api/bills/:id/request-changes — Master Admin requests edits before approval. */
export const requestFinalBillChanges = asyncHandler(async (req, res) => {
  const bill = await FinalBill.findOne(byIdOrCode(req.params.id));
  if (!bill) throw ApiError.notFound("Final bill not found");
  if (!["PENDING_APPROVAL", "APPROVED"].includes(bill.status)) {
    throw ApiError.conflict(`Cannot request changes on bill in ${bill.status} status`);
  }

  const prevStatus = bill.status;
  bill.status = "CHANGES_REQUESTED";
  bill.changeRequestNote = req.body.note || "Please review and update billing details.";
  bill.history.push({
    action: "CHANGES_REQUESTED",
    fromStatus: prevStatus,
    toStatus: "CHANGES_REQUESTED",
    actorId: req.user._id,
    actorName: req.user.name || "Master Admin",
    actorRole: req.user.role,
    note: bill.changeRequestNote,
  });
  await bill.save();

  if (bill.executionEmployeeId) {
    await notifyEmployee(bill.executionEmployeeId, {
      title: "Changes requested on final bill",
      description: `${bill.code}: ${bill.changeRequestNote}`,
      href: `/employee/tasks/${bill.workCode || bill.workId}`,
    });
  }

  return sendSuccess(res, bill.toJSON());
});

/** POST /api/bills/:id/issue — Master Admin allocates official Invoice Number & freezes financial lines. */
export const issueFinalBill = asyncHandler(async (req, res) => {
  const bill = await FinalBill.findOne(byIdOrCode(req.params.id));
  if (!bill) throw ApiError.notFound("Final bill not found");

  const idempotencyKey = req.body.idempotencyKey?.trim() || "";
  if (idempotencyKey && bill.history.some((h) => h.idempotencyKey === idempotencyKey)) {
    return sendSuccess(res, bill.toJSON());
  }

  if (["ISSUED", "SENT"].includes(bill.status) && bill.invoiceNumber) {
    return sendSuccess(res, bill.toJSON());
  }
  if (!["PENDING_APPROVAL", "APPROVED"].includes(bill.status)) {
    throw ApiError.conflict(`Bill must be approved before issuance (current status: ${bill.status})`);
  }

  const { details: agencyDetails, missingTaxFields } = await loadAgencyBillingDetails();
  const hasTax = Number(bill.totals?.taxPaise || 0) > 0;
  if (hasTax && missingTaxFields.length > 0) {
    throw ApiError.badRequest(
      `Cannot issue official Tax Invoice until Agency Billing Settings are configured: ${missingTaxFields.join(", ")}`
    );
  }

  const now = new Date();
  if (!bill.invoiceNumber) {
    const seq = await Counter.next("final_invoice");
    const year = now.getUTCFullYear();
    bill.invoiceNumber = `INV-${year}-${String(seq).padStart(4, "0")}`;
  }
  if (!bill.approvedAt) {
    bill.approvedBy = req.user._id;
    bill.approvedByName = req.user.name || "Master Admin";
    bill.approvedAt = now;
  }

  bill.agencyDetails = agencyDetails;
  const pmtSnap = await computeVerifiedPaymentSnapshot(
    bill.workId,
    bill.totals?.grandTotalPaise || 0,
    bill.creditNotes
  );
  bill.verifiedPaidPaise = pmtSnap.verifiedPaidPaise;
  bill.outstandingBalancePaise = pmtSnap.outstandingBalancePaise;
  bill.paymentStatusLabel = pmtSnap.paymentStatusLabel;
  bill.paymentReferences = pmtSnap.references;

  const prevStatus = bill.status;
  bill.status = "ISSUED";
  bill.issuedBy = req.user._id;
  bill.issuedByName = req.user.name || "Master Admin";
  bill.issuedAt = now;
  bill.adminAuthorizeSend = req.body.authorizeEmployeeSend !== false;
  bill.versions.push(createBillSnapshot(bill));
  bill.history.push({
    action: "ISSUED",
    fromStatus: prevStatus,
    toStatus: "ISSUED",
    actorId: req.user._id,
    actorName: req.user.name || "Master Admin",
    actorRole: req.user.role,
    note: `Official invoice ${bill.invoiceNumber} issued`,
    idempotencyKey,
  });
  await bill.save();

  if (bill.executionEmployeeId) {
    await notifyEmployee(bill.executionEmployeeId, {
      title: "Final invoice issued",
      description: `${bill.invoiceNumber} has been issued for ${bill.workCode || bill.clientName}.`,
      href: `/employee/tasks/${bill.workCode || bill.workId}`,
    });
  }

  return sendSuccess(res, bill.toJSON());
});

/** POST /api/bills/:id/credit-note — Legal adjustment after issuance without altering snapshot history. */
export const addFinalBillCreditNote = asyncHandler(async (req, res) => {
  const bill = await FinalBill.findOne(byIdOrCode(req.params.id));
  if (!bill) throw ApiError.notFound("Final bill not found");
  if (!["ISSUED", "SENT"].includes(bill.status)) {
    throw ApiError.conflict("Credit notes can only be issued against ISSUED or SENT bills");
  }

  const idempotencyKey = req.body.idempotencyKey?.trim() || "";
  if (idempotencyKey && bill.creditNotes.some((cn) => cn.idempotencyKey === idempotencyKey)) {
    return sendSuccess(res, bill.toJSON());
  }

  const seq = await Counter.next("final_credit_note");
  const noteNumber = `CN-${new Date().getUTCFullYear()}-${String(seq).padStart(4, "0")}`;
  bill.creditNotes.push({
    noteNumber,
    amountPaise: req.body.amountPaise,
    reason: req.body.reason,
    issuedBy: req.user._id,
    issuedByName: req.user.name || "Master Admin",
    issuedAt: new Date(),
    idempotencyKey,
  });
  bill.history.push({
    action: "CREDIT_NOTE_ISSUED",
    fromStatus: bill.status,
    toStatus: bill.status,
    actorId: req.user._id,
    actorName: req.user.name || "Master Admin",
    actorRole: req.user.role,
    note: `${noteNumber} (${req.body.reason})`,
    idempotencyKey,
  });
  await bill.save();

  return sendCreated(res, bill.toJSON());
});

/** GET /api/bills/:id/pdf — Authorized A4 Final Bill PDF stream (never drafts). */
export const getFinalBillPdf = asyncHandler(async (req, res) => {
  const bill = await FinalBill.findOne(byIdOrCode(req.params.id));
  if (!bill) throw ApiError.notFound("Final bill not found");
  const { accessLevel } = await resolveWorkAccess(req, bill.workId);
  if (accessLevel === "EXECUTION") {
    throw ApiError.forbidden("Billing documents are not available to execution employees");
  }

  if (!["APPROVED", "ISSUED", "SENT"].includes(bill.status)) {
    throw ApiError.conflict("Draft bills cannot be exported as official invoices");
  }

  const snapshot =
    Array.isArray(bill.versions) && bill.versions.length > 0
      ? bill.versions[bill.versions.length - 1]
      : null;
  const logoPath = await resolveBillingLogoPath(bill.agencyDetails);
  const output = await generateFinalBillPdf({ bill, snapshot, logoPath });
  const safeCode = String(bill.invoiceNumber || bill.code || "FinalBill").replace(/[^A-Z0-9-]/gi, "");

  res.set({
    "Content-Type": "application/pdf",
    "Content-Disposition": `inline; filename="${safeCode}.pdf"`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  return res.status(200).send(output);
});

/** POST /api/bills/:id/send-email — Dispatch Final Bill PDF via SMTP (respects configuration & permission). */
export const sendFinalBillEmail = asyncHandler(async (req, res) => {
  const bill = await FinalBill.findOne(byIdOrCode(req.params.id));
  if (!bill) throw ApiError.notFound("Final bill not found");
  const { accessLevel } = await resolveWorkAccess(req, bill.workId);

  if (accessLevel === "SALES_READONLY") {
    throw ApiError.forbidden("Sales employees cannot send final bills");
  }
  if (accessLevel === "EXECUTION" && !bill.adminAuthorizeSend) {
    throw ApiError.forbidden("Master Admin has not authorized Employee sending for this bill");
  }
  if (!["APPROVED", "ISSUED", "SENT"].includes(bill.status)) {
    throw ApiError.conflict(`Only APPROVED or ISSUED bills can be emailed (current status: ${bill.status})`);
  }

  const emailStatus = await getEmailProviderStatus();
  if (!emailStatus.configured) {
    throw ApiError.badRequest("Email service not configured");
  }

  const client = await Client.findById(bill.clientId).lean();
  const recipientEmail = (
    req.body.recipientEmail ||
    bill.customerDetails?.email ||
    client?.email ||
    ""
  )
    .trim()
    .toLowerCase();
  if (!recipientEmail) {
    throw ApiError.badRequest("Customer email address is required");
  }

  const idempotencyKey = req.body.idempotencyKey?.trim() || "";
  const invoiceNum = bill.invoiceNumber || bill.code;

  const jobRes = await enqueueEmailJob({
    templateKey: "FINAL_BILL_ISSUED",
    recipientEmail,
    recipientName: bill.customerDetails?.name || bill.clientName,
    variables: {
      clientName: bill.customerDetails?.name || bill.clientName,
      invoiceNumber: invoiceNum,
      workCode: bill.workCode || String(bill.workId),
      issueDate: bill.issueDate ? new Date(bill.issueDate).toLocaleDateString("en-IN") : new Date().toLocaleDateString("en-IN"),
      grandTotal: formatCurrencyINR(bill.totals?.grandTotalPaise || 0),
      verifiedPaid: formatCurrencyINR(bill.verifiedPaidPaise || 0),
      outstandingBalance: formatCurrencyINR(bill.outstandingBalancePaise || 0),
      customMessage:
        req.body.message?.trim() ||
        `Please find attached invoice ${invoiceNum} for work order ${bill.workCode || "your project"}.`,
      agencyName: bill.agencyDetails?.legalName || bill.agencyDetails?.agencyName || "MAAAD Agency",
    },
    subjectOverride: req.body.subject,
    messageOverride: req.body.message,
    category: "PAYMENT",
    relatedModel: "FinalBill",
    relatedId: bill._id,
    relatedCode: invoiceNum,
    workId: bill.workId,
    quotationId: bill.quotationId,
    clientId: bill.clientId,
    billId: bill._id,
    attachmentType: "FINAL_BILL_PDF",
    idempotencyKey: idempotencyKey ? `bill-email:${bill._id}:${idempotencyKey}` : undefined,
    createdBy: req.user._id,
    createdByName: req.user.name || "Team Member",
    processImmediately: true,
  });

  if (!jobRes.job || jobRes.job.status !== "SENT") {
    throw ApiError.badRequest(jobRes.job?.lastError || "Final bill email could not be sent");
  }

  const prevStatus = bill.status;
  bill.status = "SENT";
  bill.sentBy = req.user._id;
  bill.sentByName = req.user.name || "Team Member";
  bill.sentAt = new Date();
  bill.sentRecipientEmail = recipientEmail;
  bill.history.push({
    action: "EMAILED_TO_CUSTOMER",
    fromStatus: prevStatus,
    toStatus: "SENT",
    actorId: req.user._id,
    actorName: req.user.name || "Team Member",
    actorRole: req.user.role,
    note: `Accepted by SMTP for ${recipientEmail}`,
    idempotencyKey,
  });
  await bill.save();

  return sendSuccess(res, {
    bill: bill.toJSON(),
    emailJob: jobRes.job.toJSON(),
  });
});
