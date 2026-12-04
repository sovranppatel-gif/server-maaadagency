import path from "path";
import { Client } from "../models/Client.js";
import { Counter } from "../models/Counter.js";
import { Employee } from "../models/Employee.js";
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
import { loadGeneralSettings } from "../services/settings.service.js";
import { calculatePaymentRecordAmounts } from "../services/financialCalculation.service.js";
import { quoteMilestoneFilter } from "../services/paymentSchedule.service.js";
import { ApiError } from "../utils/ApiError.js";
import { sendCreated, sendSuccess } from "../utils/apiResponse.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { byIdOrCode } from "../utils/query.js";

const BILLING_SETTINGS_KEY = "billing.config";

async function loadAgencyBillingDetails() {
  const [general, stored] = await Promise.all([
    loadGeneralSettings(),
    Setting.get(BILLING_SETTINGS_KEY, {}),
  ]);
  const s = stored || {};
  const details = {
    agencyName: general.agencyName || "Maa Ad Agency",
    legalName: s.legalName || "",
    registeredAddress: s.registeredAddress || "",
    gstin: s.gstin || "",
    stateCode: s.stateCode || "",
    billingEmail: s.billingEmail || general.supportEmail || "",
    billingPhone: s.billingPhone || general.supportPhone || "",
    defaultPaymentTerms: s.defaultPaymentTerms || "Payment due upon receipt unless agreed otherwise in writing.",
  };
  const missingTaxFields = [];
  if (!details.legalName) missingTaxFields.push("Agency legal name");
  if (!details.registeredAddress) missingTaxFields.push("Registered billing address");
  if (!details.gstin) missingTaxFields.push("Agency GSTIN");
  return { details, missingTaxFields };
}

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

async function computeVerifiedPaymentSnapshot(workId, grandTotalPaise) {
  const work = await Work.findById(workId).select("_id quotationId quotationVersion").lean();
  const quotationMilestones = work ? quoteMilestoneFilter(work) : null;
  const records = await PaymentRecord.find({
    status: { $ne: "CANCELLED" },
    $or: [{ workId }, ...(quotationMilestones ? [quotationMilestones] : [])],
  })
    .sort({ createdAt: 1 })
    .lean();

  let verifiedPaidPaise = 0;
  const references = [];
  for (const r of records) {
    const amounts = calculatePaymentRecordAmounts(r);
    verifiedPaidPaise += amounts.verifiedReceivedPaise;
    if (amounts.legacyVerifiedPaise > 0) {
      references.push({
        paymentCode: r.code,
        method: r.paymentMethod,
        referenceId: r.referenceId || "Verified",
        amountPaise: amounts.legacyVerifiedPaise,
        paymentDate: r.paymentDate,
      });
    }
    const txs = Array.isArray(r.transactions) ? r.transactions : [];
    for (const tx of txs.filter((item) => item.verificationStatus === "VERIFIED")) {
      references.push({
        paymentCode: r.code,
        method: tx.paymentMethod || r.paymentMethod,
        referenceId: tx.referenceId || (tx.entryType === "REVERSAL" ? "Reversed" : "Verified"),
        amountPaise: tx.entryType === "REVERSAL" ? -Number(tx.amountPaise || 0) : Number(tx.amountPaise || 0),
        paymentDate: tx.paymentDate || r.paymentDate,
      });
    }
  }

  const outstandingBalancePaise = Math.max(0, Number(grandTotalPaise || 0) - verifiedPaidPaise);
  const paymentStatusLabel =
    outstandingBalancePaise === 0 && Number(grandTotalPaise || 0) > 0
      ? "FULLY_PAID"
      : verifiedPaidPaise > 0
        ? "PARTIALLY_PAID"
        : "UNPAID";

  return { verifiedPaidPaise, outstandingBalancePaise, paymentStatusLabel, references };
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
    const pmtSnap = await computeVerifiedPaymentSnapshot(work._id, bill.totals?.grandTotalPaise || 0);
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
  const pmtSnap = await computeVerifiedPaymentSnapshot(bill.workId, bill.totals?.grandTotalPaise || 0);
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
  const logoPath = path.resolve(process.cwd(), "..", "frontend", "public", "images", "logo.png");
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
