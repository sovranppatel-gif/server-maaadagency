import { FinalBill } from "../models/FinalBill.js";
import { PaymentRecord } from "../models/PaymentRecord.js";
import { Project } from "../models/Project.js";
import { Quotation } from "../models/Quotation.js";
import { Work } from "../models/Work.js";
import {
  calculatePaymentRecordAmounts,
  calculateWorkFinancials,
  summarizeVerifiedCollectionsByMonth,
} from "./financialCalculation.service.js";

const APPROVED_BILL_STATUSES = ["APPROVED", "ISSUED", "SENT"];
const MONTH_LABELS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function contractKey(row) {
  return row.quotationId && row.quotationVersion
    ? `quotation:${row.quotationId}:v${row.quotationVersion}`
    : `work:${row.workId}`;
}

function unique(values) {
  return [...new Set(values.filter(Boolean).map(String))];
}

function dateMatchesRange(dates, from, to) {
  if (!from && !to) return true;
  return dates.some((value) => {
    if (!value) return false;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return false;
    return (!from || date >= from) && (!to || date <= to);
  });
}

function rowStatus(financials, reconciliationRequired) {
  if (reconciliationRequired) return "NEEDS_RECONCILIATION";
  if (financials.pendingVerificationPaise > 0) return "PENDING_VERIFICATION";
  if (financials.contractValuePaise > 0 && financials.outstandingBalancePaise === 0) return "FULLY_PAID";
  if (financials.overdueScheduledPaise > 0) return "OVERDUE";
  if (financials.verifiedReceivedPaise > 0) return "PARTIALLY_PAID";
  return "UNPAID";
}

function addReconciliationReasons(work, quotation, financials, paymentRecords, ambiguousLegacy) {
  const reasons = [];
  if (!financials.contractValuePaise) reasons.push("Contract value is missing");
  if (financials.reconciliationRequired) reasons.push("Approved bill and contract values differ");
  if (financials.scheduledOverContractPaise > 0) reasons.push("Scheduled milestones exceed contract value");
  if (financials.acceptedQuotationAmountMismatch) reasons.push("Stored accepted amount differs from the accepted quotation version");
  if (ambiguousLegacy) reasons.push("Legacy quotation payment has no version allocation");

  const acceptedVersion = Array.isArray(quotation?.versions)
    ? quotation.versions.find((version) => Number(version.version) === Number(work.quotationVersion))
    : null;
  const advance = acceptedVersion || quotation;
  if (advance?.advancePaymentType && advance.advancePaymentType !== "NONE") {
    const value = Number(advance.advancePaymentValue || 0);
    const expectedUnit = advance.advancePaymentType === "PERCENTAGE" ? "BASIS_POINTS" : "PAISE";
    if (value > 0 && advance.advancePaymentValueUnit !== expectedUnit) {
      reasons.push("Legacy advance units need confirmation");
    }
  }

  for (const record of paymentRecords) {
    const amounts = calculatePaymentRecordAmounts(record);
    if (amounts.verifiedReceivedPaise > amounts.duePaise && amounts.duePaise > 0) {
      reasons.push(`Payment record ${record.code || record._id} exceeds its milestone`);
    }
  }
  return [...new Set(reasons)];
}

function buildRow({ work, project, quotation, finalBill, paymentRecords, ambiguousLegacy }) {
  const financials = calculateWorkFinancials({
    work,
    quotation,
    finalBill,
    paymentRecords,
  });
  const reconciliationReasons = addReconciliationReasons(
    work,
    quotation,
    financials,
    paymentRecords,
    ambiguousLegacy
  );
  const transactionDates = paymentRecords.flatMap((record) => [
    record.dueDate,
    record.paymentDate,
    record.createdAt,
    ...(record.transactions || []).map((transaction) => transaction.paymentDate),
  ]);
  const paymentStatus = rowStatus(financials, reconciliationReasons.length > 0);

  return {
    workId: String(work._id),
    workCode: work.code || "",
    title: work.title || work.service || "Untitled work",
    clientId: String(work.clientId),
    clientName: work.clientName || "",
    projectId: work.projectId ? String(work.projectId) : "",
    projectName: project?.name || "",
    quotationId: work.quotationId ? String(work.quotationId) : "",
    quotationNumber: quotation?.quotationNumber || work.quotationNumber || "",
    quotationVersion: work.quotationVersion || null,
    workStatus: work.status || "UNASSIGNED",
    contractValuePaise: financials.contractValuePaise,
    contractValueSource: financials.contractValueSource,
    approvedFinalBillValuePaise: financials.approvedFinalBillValuePaise,
    finalBillId: finalBill ? String(finalBill._id) : "",
    finalBillCode: finalBill?.code || "",
    finalBillStatus: finalBill?.status || "",
    scheduledDuesPaise: financials.totalMilestonesDuePaise,
    verifiedReceivedPaise: financials.verifiedReceivedPaise,
    pendingVerificationPaise: financials.pendingVerificationPaise,
    outstandingBalancePaise: financials.outstandingBalancePaise,
    overdueAmountPaise: financials.overdueScheduledPaise,
    nextPaymentDate: financials.nextDuePayment?.dueDate || null,
    paymentProgressPercent: financials.paymentCompletionPercent,
    paymentStatus,
    hasPendingVerification: financials.pendingVerificationPaise > 0,
    isOverdue: financials.overdueScheduledPaise > 0,
    reconciliationRequired: reconciliationReasons.length > 0,
    reconciliationReasons,
    activityDates: transactionDates,
    createdAt: work.createdAt,
    milestoneIds: paymentRecords.map((record) => String(record._id)),
  };
}

function filterRows(rows, query) {
  const from = query.from ? new Date(`${query.from}T00:00:00.000Z`) : null;
  const to = query.to ? new Date(`${query.to}T23:59:59.999Z`) : null;
  const search = String(query.search || "").trim().toLocaleLowerCase();

  return rows.filter((row) => {
    if (query.clientId && row.clientId !== String(query.clientId)) return false;
    if (query.workStatus && row.workStatus !== query.workStatus) return false;
    if (query.paymentStatus && row.paymentStatus !== query.paymentStatus) return false;
    if (query.overdueOnly && !row.isOverdue) return false;
    if (query.pendingVerificationOnly && !row.hasPendingVerification) return false;
    if (search && ![
      row.clientName,
      row.workCode,
      row.title,
      row.projectName,
      row.quotationNumber,
    ].some((value) => value.toLocaleLowerCase().includes(search))) return false;
    if (!dateMatchesRange([...row.activityDates, row.createdAt], from, to)) return false;
    return true;
  });
}

function sortRows(rows, sort) {
  const sorters = {
    "contract-desc": (a, b) => b.contractValuePaise - a.contractValuePaise,
    "outstanding-desc": (a, b) => b.outstandingBalancePaise - a.outstandingBalancePaise,
    "overdue-desc": (a, b) => b.overdueAmountPaise - a.overdueAmountPaise,
    "next-due-asc": (a, b) =>
      (a.nextPaymentDate ? new Date(a.nextPaymentDate).getTime() : Number.MAX_SAFE_INTEGER) -
      (b.nextPaymentDate ? new Date(b.nextPaymentDate).getTime() : Number.MAX_SAFE_INTEGER),
    "client-asc": (a, b) => a.clientName.localeCompare(b.clientName),
    "created-desc": (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime(),
  };
  return rows.sort(sorters[sort] || sorters["created-desc"]);
}

function summarizeAccounts(rows, paymentRecords, now) {
  const contracts = new Map();
  for (const row of rows) {
    const key = contractKey(row);
    const current = contracts.get(key) || {
      valuePaise: 0,
      receivedPaise: 0,
      scheduledOutstandingPaise: 0,
    };
    current.valuePaise = Math.max(current.valuePaise, row.contractValuePaise);
    current.receivedPaise += row.verifiedReceivedPaise;
    current.scheduledOutstandingPaise += row.outstandingBalancePaise;
    contracts.set(key, current);
  }

  let totalContractValuePaise = 0;
  let totalOutstandingBalancePaise = 0;
  for (const contract of contracts.values()) {
    totalContractValuePaise += contract.valuePaise;
    totalOutstandingBalancePaise += contract.valuePaise > 0
      ? Math.max(0, contract.valuePaise - contract.receivedPaise)
      : contract.scheduledOutstandingPaise;
  }

  const activeRecords = paymentRecords.filter((record) => record.status !== "CANCELLED");
  let totalVerifiedCollectionsPaise = 0;
  let totalPendingVerificationPaise = 0;
  let totalOverduePaise = 0;
  let totalScheduledDuesPaise = 0;
  for (const record of activeRecords) {
    const amounts = calculatePaymentRecordAmounts(record, now);
    totalVerifiedCollectionsPaise += amounts.verifiedReceivedPaise;
    totalPendingVerificationPaise += amounts.pendingVerificationPaise;
    totalScheduledDuesPaise += amounts.duePaise;
    const dueDate = record.dueDate ? new Date(record.dueDate) : null;
    if (
      amounts.remainingPaise > 0 &&
      dueDate &&
      !Number.isNaN(dueDate.getTime()) &&
      dueDate < now
    ) {
      totalOverduePaise += amounts.remainingPaise;
    }
  }

  const currentYear = now.getUTCFullYear();
  const monthlyPaise = summarizeVerifiedCollectionsByMonth(activeRecords, currentYear);
  return {
    scope: "ALL_WORK_ORDERS",
    totalContractValuePaise,
    totalScheduledDuesPaise,
    totalVerifiedCollectionsPaise,
    totalOutstandingBalancePaise,
    totalOverduePaise,
    totalPendingVerificationPaise,
    currentMonthCollectionsPaise: monthlyPaise[now.getUTCMonth()],
  };
}

export async function getPaymentDashboard(query, now = new Date()) {
  const page = Number(query.page) || 1;
  const limit = Number(query.limit) || 25;
  const year = query.year || now.getUTCFullYear();
  const [works, paymentRecords] = await Promise.all([
    Work.find({}).sort({ createdAt: -1 }).lean(),
    PaymentRecord.find({ status: { $ne: "CANCELLED" } }).lean(),
  ]);
  const workIds = works.map((work) => work._id);
  const quotationIds = unique(works.map((work) => work.quotationId));
  const projectIds = unique(works.map((work) => work.projectId));
  const [quotations, projects, finalBills] = await Promise.all([
    quotationIds.length ? Quotation.find({ _id: { $in: quotationIds } }).lean() : [],
    projectIds.length ? Project.find({ _id: { $in: projectIds } }).lean() : [],
    workIds.length
      ? FinalBill.find({ workId: { $in: workIds }, status: { $in: APPROVED_BILL_STATUSES } })
        .sort({ approvedAt: -1, createdAt: -1 })
        .lean()
      : [],
  ]);

  const workById = new Map(works.map((work) => [String(work._id), work]));
  const worksByQuotation = new Map();
  for (const work of works) {
    if (!work.quotationId) continue;
    const key = String(work.quotationId);
    const matching = worksByQuotation.get(key) || [];
    matching.push(work);
    worksByQuotation.set(key, matching);
  }
  const quotationById = new Map(quotations.map((quote) => [String(quote._id), quote]));
  const projectById = new Map(projects.map((project) => [String(project._id), project]));
  const billByWork = new Map(finalBills.map((bill) => [String(bill.workId), bill]));
  const recordsByWork = new Map(works.map((work) => [String(work._id), []]));
  const ambiguousLegacyWorkIds = new Set();
  const assignedRecordIds = new Set();

  for (const record of paymentRecords) {
    if (record.workId && recordsByWork.has(String(record.workId))) {
      recordsByWork.get(String(record.workId)).push(record);
      assignedRecordIds.add(String(record._id));
      continue;
    }
    if (!record.quotationId) continue;
    const candidates = worksByQuotation.get(String(record.quotationId)) || [];
    let target;
    if (record.quotationVersion) {
      target = candidates.find((work) => Number(work.quotationVersion) === Number(record.quotationVersion));
    } else if (candidates.length === 1) {
      target = candidates[0];
    } else if (candidates.length > 1) {
      const quote = quotationById.get(String(record.quotationId));
      target = candidates.find((work) => String(work._id) === String(quote?.convertedWorkId));
      if (!target) {
        target = [...candidates].sort((a, b) =>
          new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime()
        )[0];
      }
      if (target) ambiguousLegacyWorkIds.add(String(target._id));
    }
    if (target) {
      recordsByWork.get(String(target._id)).push(record);
      assignedRecordIds.add(String(record._id));
    }
  }

  const allRows = works.map((work) => {
    const paymentItems = recordsByWork.get(String(work._id)) || [];
    return buildRow({
      work,
      project: projectById.get(String(work.projectId)),
      quotation: quotationById.get(String(work.quotationId)),
      finalBill: billByWork.get(String(work._id)),
      paymentRecords: paymentItems,
      ambiguousLegacy: ambiguousLegacyWorkIds.has(String(work._id)),
    });
  });
  const allSummary = summarizeAccounts(allRows, paymentRecords, now);
  const filteredRows = sortRows(filterRows(allRows, query), query.sort);
  const start = (page - 1) * limit;
  const clients = [...new Map(allRows.map((row) => [
    row.clientId,
    { id: row.clientId, name: row.clientName },
  ])).values()].sort((a, b) => a.name.localeCompare(b.name));
  const monthlyCollectionsPaise = summarizeVerifiedCollectionsByMonth(paymentRecords, year);
  const unlinkedOutstandingPaise = paymentRecords
    .filter((record) => record.status !== "CANCELLED" && !assignedRecordIds.has(String(record._id)))
    .reduce((sum, record) => sum + calculatePaymentRecordAmounts(record, now).remainingPaise, 0);

  return {
    summary: {
      ...allSummary,
      totalOutstandingBalancePaise: allSummary.totalOutstandingBalancePaise + unlinkedOutstandingPaise,
    },
    monthlyCollections: MONTH_LABELS.map((label, index) => ({
      month: index + 1,
      label,
      amountPaise: monthlyCollectionsPaise[index],
    })),
    collectionYear: year,
    clients,
    items: filteredRows.slice(start, start + limit),
    meta: {
      page,
      limit,
      total: filteredRows.length,
      totalPages: Math.ceil(filteredRows.length / limit),
      filtered: filteredRows.length !== allRows.length || Boolean(
        query.search || query.clientId || query.workStatus || query.paymentStatus ||
        query.overdueOnly || query.pendingVerificationOnly || query.from || query.to
      ),
      totalWorkOrders: allRows.length,
    },
  };
}
