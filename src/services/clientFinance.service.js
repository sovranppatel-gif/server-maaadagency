import { Client } from "../models/Client.js";
import { FinalBill } from "../models/FinalBill.js";
import { PaymentPromise } from "../models/PaymentPromise.js";
import { PaymentRecord } from "../models/PaymentRecord.js";
import { Quotation } from "../models/Quotation.js";
import { Work } from "../models/Work.js";
import { calculatePaymentRecordAmounts, calculateWorkFinancials } from "./financialCalculation.service.js";
import { ApiError } from "../utils/ApiError.js";
import { byIdOrCode } from "../utils/query.js";

function isSalesUser(user) {
  return user?.role === "EMPLOYEE" && user.employee?.department === "Sales";
}

function contractKey(work) {
  return work.quotationId && work.quotationVersion
    ? `quotation:${work.quotationId}:v${work.quotationVersion}`
    : `work:${work._id}`;
}

function assignPaymentRecords(works, quotations, records) {
  const recordsByWork = new Map(works.map((work) => [String(work._id), []]));
  const worksByQuotation = new Map();
  for (const work of works) {
    if (!work.quotationId) continue;
    const key = String(work.quotationId);
    worksByQuotation.set(key, [...(worksByQuotation.get(key) || []), work]);
  }
  const quotationById = new Map(quotations.map((quote) => [String(quote._id), quote]));
  const unassigned = [];
  for (const record of records) {
    if (record.workId && recordsByWork.has(String(record.workId))) {
      recordsByWork.get(String(record.workId)).push(record);
      continue;
    }
    if (!record.quotationId) {
      unassigned.push(record);
      continue;
    }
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
    }
    if (target) recordsByWork.get(String(target._id)).push(record);
    else unassigned.push(record);
  }
  return { recordsByWork, unassigned };
}

function dateValue(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function buildAccounts({ clients, works, quotations, bills, paymentRecords, promises, now }) {
  const quotationById = new Map(quotations.map((quote) => [String(quote._id), quote]));
  const billByWork = new Map(bills.map((bill) => [String(bill.workId), bill]));
  const { recordsByWork, unassigned } = assignPaymentRecords(works, quotations, paymentRecords);
  const accounts = new Map(clients.map((client) => [String(client._id), {
    clientId: String(client._id),
    clientCode: client.code || "",
    clientName: client.company || client.name,
    contactName: client.name,
    company: client.company || "",
    email: client.email || "",
    phone: client.phoneDisplay || client.phone || "",
    totalContractValuePaise: 0,
    totalBilledPaise: 0,
    invoiceOutstandingPaise: 0,
    verifiedReceivedPaise: 0,
    pendingVerificationPaise: 0,
    outstandingBalancePaise: 0,
    overdueAmountPaise: 0,
    openPromiseAmountPaise: 0,
    openPromiseCount: 0,
    worksCount: 0,
    invoicesCount: 0,
    nextDueDate: null,
    lastActivityAt: client.updatedAt || client.createdAt,
    riskStatus: "CLEAR",
    works: [],
    contracts: new Map(),
  }]));

  for (const work of works) {
    const account = accounts.get(String(work.clientId));
    if (!account) continue;
    const quote = quotationById.get(String(work.quotationId));
    const bill = billByWork.get(String(work._id));
    const records = recordsByWork.get(String(work._id)) || [];
    const financials = calculateWorkFinancials({
      work,
      quotation: quote,
      finalBill: bill,
      paymentRecords: records,
      now,
    });
    const contract = account.contracts.get(contractKey(work)) || {
      valuePaise: 0,
      receivedPaise: 0,
      scheduledOutstandingPaise: 0,
    };
    contract.valuePaise = Math.max(contract.valuePaise, financials.contractValuePaise);
    contract.receivedPaise += financials.verifiedReceivedPaise;
    contract.scheduledOutstandingPaise += financials.scheduledOutstandingPaise;
    account.contracts.set(contractKey(work), contract);

    account.verifiedReceivedPaise += financials.verifiedReceivedPaise;
    account.pendingVerificationPaise += financials.pendingVerificationPaise;
    account.overdueAmountPaise += financials.overdueScheduledPaise;
    account.worksCount += 1;
    if (bill && bill.status !== "CANCELLED") {
      const creditNotesPaise = (bill.creditNotes || []).reduce((sum, note) => sum + Number(note.amountPaise || 0), 0);
      const adjustedTotalPaise = Math.max(0, Number(bill.totals?.grandTotalPaise || 0) - creditNotesPaise);
      const invoiceOutstandingPaise = Math.max(0, adjustedTotalPaise - financials.verifiedReceivedPaise);
      account.totalBilledPaise += Number(bill.totals?.grandTotalPaise || 0);
      account.invoiceOutstandingPaise += invoiceOutstandingPaise;
      account.invoicesCount += 1;
    }
    const dueDate = dateValue(financials.nextDuePayment?.dueDate);
    if (dueDate && (!account.nextDueDate || dueDate < new Date(account.nextDueDate))) {
      account.nextDueDate = dueDate.toISOString();
    }
    const activityDates = [
      work.updatedAt,
      ...records.flatMap((record) => [
        record.updatedAt,
        record.createdAt,
        ...(record.transactions || []).map((transaction) => transaction.paymentDate),
      ]),
    ].map(dateValue).filter(Boolean);
    const latestActivity = activityDates.sort((a, b) => b.getTime() - a.getTime())[0];
    if (latestActivity && latestActivity > new Date(account.lastActivityAt || 0)) {
      account.lastActivityAt = latestActivity.toISOString();
    }
    account.works.push({
      workId: String(work._id),
      workCode: work.code || "",
      title: work.title || work.service || "",
      service: work.service || "",
      status: work.status || "",
      contractValuePaise: financials.contractValuePaise,
      contractValueSource: financials.contractValueSource,
      verifiedReceivedPaise: financials.verifiedReceivedPaise,
      pendingVerificationPaise: financials.pendingVerificationPaise,
      outstandingBalancePaise: financials.outstandingBalancePaise,
      overdueAmountPaise: financials.overdueScheduledPaise,
      reconciliationRequired: financials.reconciliationRequired ||
        financials.acceptedQuotationAmountMismatch ||
        financials.scheduledOverContractPaise > 0,
      nextDuePayment: financials.nextDuePayment,
      finalBill: bill ? {
        id: String(bill._id),
        code: bill.code,
        invoiceNumber: bill.invoiceNumber || "",
        status: bill.status,
        totalPaise: Number(bill.totals?.grandTotalPaise || 0),
        outstandingBalancePaise: bill && bill.status !== "CANCELLED"
          ? Math.max(0, Number(bill.totals?.grandTotalPaise || 0) -
            (bill.creditNotes || []).reduce((sum, note) => sum + Number(note.amountPaise || 0), 0) -
            financials.verifiedReceivedPaise)
          : 0,
      } : null,
    });
  }

  for (const record of unassigned) {
    const account = accounts.get(String(record.clientId));
    if (!account) continue;
    const amounts = calculatePaymentRecordAmounts(record, now);
    account.verifiedReceivedPaise += amounts.verifiedReceivedPaise;
    account.pendingVerificationPaise += amounts.pendingVerificationPaise;
    account.outstandingBalancePaise += amounts.remainingPaise;
    if (amounts.remainingPaise > 0) {
      const dueDate = dateValue(record.dueDate);
      if (dueDate && dueDate < now) account.overdueAmountPaise += amounts.remainingPaise;
      if (dueDate && (!account.nextDueDate || dueDate < new Date(account.nextDueDate))) {
        account.nextDueDate = dueDate.toISOString();
      }
    }
  }

  for (const promise of promises) {
    const account = accounts.get(String(promise.clientId));
    if (!account || promise.status === "CANCELLED" || promise.status === "FULFILLED") continue;
    account.openPromiseAmountPaise += Math.max(0, Number(promise.promisedAmountPaise || 0) - Number(promise.fulfilledAmountPaise || 0));
    account.openPromiseCount += 1;
  }

  for (const account of accounts.values()) {
    for (const contract of account.contracts.values()) {
      account.totalContractValuePaise += contract.valuePaise;
      account.outstandingBalancePaise += contract.valuePaise > 0
        ? Math.max(0, contract.valuePaise - contract.receivedPaise)
        : contract.scheduledOutstandingPaise;
    }
    account.riskStatus = account.overdueAmountPaise > 0
      ? "OVERDUE"
      : account.openPromiseCount > 0
        ? "FOLLOW_UP"
        : account.outstandingBalancePaise > 0
          ? "OUTSTANDING"
          : "CLEAR";
    delete account.contracts;
  }
  return accounts;
}

async function loadClientDataset({ user, clientId }) {
  const sales = user?.role === "EMPLOYEE";
  if (sales && !isSalesUser(user)) throw ApiError.forbidden("Financial access is limited to Sales employees and Master Admin");
  const workFilter = {};
  if (clientId) workFilter.clientId = clientId;
  if (sales) workFilter.salesEmployeeId = user.employee._id;
  const works = await Work.find(workFilter).sort({ createdAt: -1 }).lean();
  if (clientId && sales && works.length === 0) {
    throw ApiError.forbidden("You are not assigned to this client account");
  }
  const workIds = works.map((work) => work._id);
  const quotationIds = [...new Set(works.map((work) => String(work.quotationId || "")).filter(Boolean))];
  const clientFilter = clientId ? { _id: clientId } : sales ? { _id: { $in: [...new Set(works.map((work) => String(work.clientId)))] } } : {};
  const recordClauses = [
    { workId: { $in: workIds } },
    ...(quotationIds.length ? [{ quotationId: { $in: quotationIds }, workId: null }] : []),
  ];
  if (!sales) {
    recordClauses.push({
      ...(clientId ? { clientId } : {}),
      workId: null,
      quotationId: null,
    });
  }
  const [clients, quotations, bills, paymentRecords, promises] = await Promise.all([
    Client.find(clientFilter).lean(),
    Quotation.find({
      $or: [
        ...(quotationIds.length ? [{ _id: { $in: quotationIds } }] : []),
        { customerDecisionStatus: "ACCEPTED" },
        { status: "ACCEPTED" },
        { customerDecisionHistory: { $elemMatch: { outcome: "ACCEPTED" } } },
        { versions: { $elemMatch: { $or: [{ customerDecisionStatus: "ACCEPTED" }, { status: "ACCEPTED" }] } } },
      ],
    }).lean(),
    workIds.length ? FinalBill.find({ workId: { $in: workIds }, status: { $ne: "CANCELLED" } }).sort({ createdAt: -1 }).lean() : [],
    PaymentRecord.find({ status: { $ne: "CANCELLED" }, $or: recordClauses }).sort({ createdAt: -1 }).lean(),
    PaymentPromise.find({
      ...(clientId ? { clientId } : sales ? { workId: { $in: workIds } } : {}),
      ...(sales ? { workId: { $in: workIds } } : {}),
    }).sort({ promisedDate: 1 }).lean(),
  ]);
  if (clientId && clients.length === 0) throw ApiError.notFound("Client not found");
  const accounts = buildAccounts({ clients, works, quotations, bills, paymentRecords, promises, now: new Date() });
  return { clients, works, quotations, bills, paymentRecords, promises, accounts };
}

export async function listClientFinances(query, user) {
  const data = await loadClientDataset({ user });
  const search = String(query.search || "").trim().toLocaleLowerCase();
  let items = [...data.accounts.values()].filter((account) => {
    if (search && ![account.clientName, account.contactName, account.company, account.clientCode, account.email]
      .some((value) => String(value || "").toLocaleLowerCase().includes(search))) return false;
    if (query.status && account.riskStatus !== query.status) return false;
    if (query.overdueOnly && account.overdueAmountPaise <= 0) return false;
    if (query.outstandingOnly && account.outstandingBalancePaise <= 0) return false;
    return true;
  });
  const sorters = {
    "outstanding-desc": (a, b) => b.outstandingBalancePaise - a.outstandingBalancePaise,
    "overdue-desc": (a, b) => b.overdueAmountPaise - a.overdueAmountPaise,
    "name-asc": (a, b) => a.clientName.localeCompare(b.clientName),
    "recent-desc": (a, b) => new Date(b.lastActivityAt || 0).getTime() - new Date(a.lastActivityAt || 0).getTime(),
  };
  items.sort(sorters[query.sort] || sorters["outstanding-desc"]);
  const total = items.length;
  const page = Number(query.page) || 1;
  const limit = Number(query.limit) || 25;
  const selected = items.slice((page - 1) * limit, page * limit);
  const summary = items.reduce((result, account) => {
    result.clientCount += 1;
    result.contractValuePaise += account.totalContractValuePaise;
    result.verifiedReceivedPaise += account.verifiedReceivedPaise;
    result.pendingVerificationPaise += account.pendingVerificationPaise;
    result.outstandingBalancePaise += account.outstandingBalancePaise;
    result.overdueAmountPaise += account.overdueAmountPaise;
    result.overdueClientCount += account.overdueAmountPaise > 0 ? 1 : 0;
    result.promiseCount += account.openPromiseCount;
    return result;
  }, {
    clientCount: 0,
    contractValuePaise: 0,
    verifiedReceivedPaise: 0,
    pendingVerificationPaise: 0,
    outstandingBalancePaise: 0,
    overdueAmountPaise: 0,
    overdueClientCount: 0,
    promiseCount: 0,
  });
  return {
    items: selected.map(({ works: _works, ...account }) => account),
    summary,
    meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
}

function kolkataParts(date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  return Object.fromEntries(parts.map(({ type, value }) => [type, value]));
}

function kolkataDayStart(date) {
  const { year, month, day } = kolkataParts(date);
  return new Date(`${year}-${month}-${day}T00:00:00+05:30`);
}

function kolkataDateString(date) {
  const { year, month, day } = kolkataParts(date);
  return `${year}-${month}-${day}`;
}

function rangeBounds(from, to, now) {
  const today = kolkataDateString(now);
  const currentMonthStart = `${today.slice(0, 7)}-01`;
  const periodFrom = from || currentMonthStart;
  const periodTo = to || today;
  return {
    periodFrom,
    periodTo,
    start: new Date(`${periodFrom}T00:00:00+05:30`),
    end: new Date(new Date(`${periodTo}T00:00:00+05:30`).getTime() + 86_400_000 - 1),
  };
}

function acceptedQuotationEvents(quotations) {
  const events = [];
  const seen = new Set();
  for (const quotation of quotations) {
    const snapshots = new Map((quotation.versions || []).map((version) => [Number(version.version), version]));
    const decisions = new Map();
    for (const decision of quotation.customerDecisionHistory || []) {
      if (decision.outcome === "ACCEPTED" && decision.quotationVersion) {
        decisions.set(Number(decision.quotationVersion), decision);
      }
    }

    if (quotation.customerDecisionStatus === "ACCEPTED" || quotation.status === "ACCEPTED") {
      const version = Number(quotation.version);
      if (!decisions.has(version)) {
        decisions.set(version, quotation.customerDecision || {
          outcome: "ACCEPTED",
          quotationVersion: version,
          decidedAt: quotation.convertedAt || quotation.updatedAt,
        });
      }
    }

    for (const snapshot of quotation.versions || []) {
      if ((snapshot.customerDecisionStatus === "ACCEPTED" || snapshot.status === "ACCEPTED") &&
        !decisions.has(Number(snapshot.version))) {
        decisions.set(Number(snapshot.version), snapshot.customerDecision || {
          outcome: "ACCEPTED",
          quotationVersion: snapshot.version,
          decidedAt: snapshot.convertedAt,
        });
      }
    }

    for (const [version, decision] of decisions) {
      const snapshot = version === Number(quotation.version) ? quotation : snapshots.get(version);
      if (!snapshot || snapshot.customerDecisionVerificationStatus === "PENDING_VERIFICATION") continue;
      const date = dateValue(decision.decidedAt || snapshot.customerDecision?.decidedAt || snapshot.convertedAt);
      const amountPaise = Math.max(0, Number(snapshot.totals?.grandTotalPaise || 0));
      const key = `${quotation._id}:${version}`;
      if (!date || seen.has(key)) continue;
      seen.add(key);
      events.push({
        quotationId: String(quotation._id),
        quotationVersion: version,
        amountPaise,
        acceptedAt: date,
        isCurrentVersion: version === Number(quotation.version),
      });
    }
  }
  return events;
}

function addVerifiedCollections(records, start, end) {
  let total = 0;
  for (const record of records) {
    const amounts = calculatePaymentRecordAmounts(record);
    const legacyDate = dateValue(record.paymentDate);
    if (amounts.legacyVerifiedPaise > 0 && legacyDate && legacyDate >= start && legacyDate <= end) {
      total += amounts.legacyVerifiedPaise;
    }
    for (const transaction of record.transactions || []) {
      if (transaction.verificationStatus !== "VERIFIED") continue;
      const date = dateValue(transaction.paymentDate);
      if (!date || date < start || date > end) continue;
      const amount = Math.max(0, Number(transaction.amountPaise || 0));
      total += transaction.entryType === "REVERSAL" ? -amount : amount;
    }
  }
  return total;
}

function addDueToAging(aging, amountPaise, dueDate, todayStart) {
  if (amountPaise <= 0) return;
  const due = dateValue(dueDate);
  if (!due) {
    aging.unscheduledOutstandingPaise += amountPaise;
    return;
  }
  if (due >= todayStart) {
    aging.notYetDuePaise += amountPaise;
    return;
  }
  const daysLate = Math.max(1, Math.floor((todayStart.getTime() - due.getTime()) / 86_400_000));
  const bucket = daysLate <= 30
    ? "days1To30Paise"
    : daysLate <= 60
      ? "days31To60Paise"
      : daysLate <= 90
        ? "days61To90Paise"
        : "over90DaysPaise";
  aging[bucket] += amountPaise;
}

export function buildClientFinanceDashboardData(data, { from, to, now = new Date() } = {}) {
  const accounts = [...data.accounts.values()];
  const summary = accounts.reduce((result, account) => {
    result.totalContractValuePaise += account.totalContractValuePaise;
    result.verifiedCollectionsPaise += account.verifiedReceivedPaise;
    result.outstandingBalancePaise += account.outstandingBalancePaise;
    result.overdueAmountPaise += account.overdueAmountPaise;
    result.pendingVerificationPaise += account.pendingVerificationPaise;
    result.overdueClientCount += account.overdueAmountPaise > 0 ? 1 : 0;
    return result;
  }, {
    totalContractValuePaise: 0,
    verifiedCollectionsPaise: 0,
    outstandingBalancePaise: 0,
    overdueAmountPaise: 0,
    pendingVerificationPaise: 0,
    overdueClientCount: 0,
  });

  const { periodFrom, periodTo, start, end } = rangeBounds(from, to, now);
  const todayStart = kolkataDayStart(now);
  const currentMonthStart = new Date(`${kolkataDateString(now).slice(0, 7)}-01T00:00:00+05:30`);
  const verifiedAccepted = acceptedQuotationEvents(data.quotations);
  const filteredAccepted = verifiedAccepted.filter((event) => event.acceptedAt >= start && event.acceptedAt <= end);
  const monthly = new Map();
  const rangeStartMonth = new Date(`${periodFrom.slice(0, 7)}-01T00:00:00+05:30`);
  const rangeEndMonth = new Date(`${periodTo.slice(0, 7)}-01T00:00:00+05:30`);
  for (let cursor = new Date(rangeStartMonth), index = 0; cursor <= rangeEndMonth && index < 36; index += 1) {
    const parts = kolkataParts(cursor);
    const key = `${parts.year}-${parts.month}`;
    monthly.set(key, {
      label: `${new Intl.DateTimeFormat("en", { timeZone: "Asia/Kolkata", month: "short" }).format(cursor)}${rangeStartMonth.getFullYear() !== rangeEndMonth.getFullYear() ? ` ${String(parts.year).slice(-2)}` : ""}`,
      acceptedContractValuePaise: 0,
      collectionsPaise: 0,
    });
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  for (const event of filteredAccepted) {
    const parts = kolkataParts(event.acceptedAt);
    const bucket = monthly.get(`${parts.year}-${parts.month}`);
    if (bucket) bucket.acceptedContractValuePaise += event.amountPaise;
  }
  for (const record of data.paymentRecords) {
    const amounts = calculatePaymentRecordAmounts(record, now);
    const legacyDate = dateValue(record.paymentDate);
    if (amounts.legacyVerifiedPaise > 0 && legacyDate && legacyDate >= start && legacyDate <= end) {
      const parts = kolkataParts(legacyDate);
      const bucket = monthly.get(`${parts.year}-${parts.month}`);
      if (bucket) bucket.collectionsPaise += amounts.legacyVerifiedPaise;
    }
    for (const transaction of record.transactions || []) {
      if (transaction.verificationStatus !== "VERIFIED") continue;
      const date = dateValue(transaction.paymentDate);
      if (!date || date < start || date > end) continue;
      const parts = kolkataParts(date);
      const bucket = monthly.get(`${parts.year}-${parts.month}`);
      if (bucket) {
        const amount = Math.max(0, Number(transaction.amountPaise || 0));
        bucket.collectionsPaise += transaction.entryType === "REVERSAL" ? -amount : amount;
      }
    }
  }

  const aging = {
    notYetDuePaise: 0,
    days1To30Paise: 0,
    days31To60Paise: 0,
    days61To90Paise: 0,
    over90DaysPaise: 0,
    unscheduledOutstandingPaise: 0,
  };
  const { recordsByWork, unassigned } = assignPaymentRecords(data.works, data.quotations, data.paymentRecords);
  const worksByClient = new Map();
  for (const work of data.works) {
    const key = String(work.clientId);
    if (!worksByClient.has(key)) worksByClient.set(key, []);
    worksByClient.get(key).push(work);
  }
  const workOutstandingByClient = new Map();
  let reconciliationExceptions = 0;
  for (const account of accounts) {
    const accountWorks = new Map(account.works.map((work) => [work.workId, work]));
    let clientWorkOutstandingPaise = 0;
    for (const work of worksByClient.get(account.clientId) || []) {
      const finance = accountWorks.get(String(work._id));
      if (!finance) continue;
      if (finance.reconciliationRequired) reconciliationExceptions += 1;
      clientWorkOutstandingPaise += finance.outstandingBalancePaise;
      let allocatable = finance.outstandingBalancePaise;
      const records = [...(recordsByWork.get(String(work._id)) || [])].sort((a, b) =>
        (dateValue(a.dueDate)?.getTime() ?? Number.MAX_SAFE_INTEGER) -
        (dateValue(b.dueDate)?.getTime() ?? Number.MAX_SAFE_INTEGER)
      );
      for (const record of records) {
        const remaining = calculatePaymentRecordAmounts(record, now).remainingPaise;
        const allocated = Math.min(remaining, allocatable);
        addDueToAging(aging, allocated, record.dueDate, todayStart);
        allocatable -= allocated;
      }
      if (allocatable > 0) aging.unscheduledOutstandingPaise += allocatable;
    }
    workOutstandingByClient.set(
      account.clientId,
      Math.max(0, account.outstandingBalancePaise - clientWorkOutstandingPaise)
    );
  }
  const unassignedAgingByClient = new Map();
  for (const record of unassigned) {
    const clientId = String(record.clientId);
    const remainingForClient = workOutstandingByClient.get(clientId) ?? 0;
    const alreadyAllocated = unassignedAgingByClient.get(clientId) || 0;
    const remaining = Math.min(
      calculatePaymentRecordAmounts(record, now).remainingPaise,
      Math.max(0, remainingForClient - alreadyAllocated)
    );
    addDueToAging(aging, remaining, record.dueDate, todayStart);
    unassignedAgingByClient.set(clientId, alreadyAllocated + remaining);
  }

  const workByQuotationVersion = new Map(data.works.map((work) => [
    `${work.quotationId}:${Number(work.quotationVersion || 0)}`,
    work,
  ]));
  const acceptedAwaitingWorkAssignment = verifiedAccepted.filter((event) => {
    if (!event.isCurrentVersion) return false;
    const work = workByQuotationVersion.get(`${event.quotationId}:${event.quotationVersion}`);
    return !work || !work.employeeId || work.status === "UNASSIGNED";
  }).length;
  const pendingVerificationCount = data.paymentRecords.reduce((count, record) =>
    count + (record.transactions || []).filter((transaction) =>
      transaction.entryType !== "REVERSAL" && transaction.verificationStatus === "PENDING_VERIFICATION"
    ).length, 0);

  const worksById = new Map(data.works.map((work) => [String(work._id), work]));
  const recentPayments = data.paymentRecords.flatMap((record) => {
    const work = worksById.get(String(record.workId || ""));
    const base = {
      clientName: record.clientName || "",
      workTitle: work?.title || work?.service || record.paymentMilestone || record.workCode || "Unlinked payment",
      workId: record.workId ? String(record.workId) : "",
    };
    const transactions = (record.transactions || []).map((transaction) => ({
      id: `${record._id}:${transaction._id}`,
      ...base,
      amountPaise: transaction.entryType === "REVERSAL"
        ? -Math.max(0, Number(transaction.amountPaise || 0))
        : Math.max(0, Number(transaction.amountPaise || 0)),
      paymentDate: transaction.paymentDate,
      paymentMethod: transaction.paymentMethod || record.paymentMethod || "OTHER",
      verificationStatus: transaction.verificationStatus || "PENDING_VERIFICATION",
      entryType: transaction.entryType || "PAYMENT",
    }));
    const amounts = calculatePaymentRecordAmounts(record, now);
    if (amounts.legacyVerifiedPaise > 0 && record.paymentDate) {
      transactions.push({
        id: `${record._id}:legacy`,
        ...base,
        amountPaise: amounts.legacyVerifiedPaise,
        paymentDate: record.paymentDate,
        paymentMethod: record.paymentMethod || "OTHER",
        verificationStatus: "VERIFIED",
        entryType: "PAYMENT",
      });
    }
    return transactions;
  }).filter((transaction) => dateValue(transaction.paymentDate))
    .sort((a, b) => new Date(b.paymentDate).getTime() - new Date(a.paymentDate).getTime())
    .slice(0, 5);

  return {
    summary: {
      ...summary,
      currentMonthCollectionsPaise: addVerifiedCollections(data.paymentRecords, currentMonthStart, now),
      periodCollectionsPaise: addVerifiedCollections(data.paymentRecords, start, end),
      acceptedContractValueInRangePaise: filteredAccepted.reduce((sum, event) => sum + event.amountPaise, 0),
      overpaidPaise: accounts.reduce((sum, account) =>
        sum + Math.max(0, account.verifiedReceivedPaise - account.totalContractValuePaise), 0),
      reconciliationExceptions,
      pendingVerificationCount,
    },
    monthlyPerformance: [...monthly.values()],
    aging,
    acceptedQuotationVersions: verifiedAccepted.length,
    acceptedAwaitingWorkAssignment,
    recentPayments,
    topOutstandingClients: accounts
      .filter((account) => account.outstandingBalancePaise > 0)
      .sort((a, b) => b.outstandingBalancePaise - a.outstandingBalancePaise)
      .slice(0, 5)
      .map((account) => ({
        clientId: account.clientId,
        clientName: account.clientName,
        outstandingBalancePaise: account.outstandingBalancePaise,
        overdueAmountPaise: account.overdueAmountPaise,
      })),
  };
}

export async function getClientFinanceDashboardData(options = {}) {
  const data = await loadClientDataset({ user: { role: "MASTER_ADMIN" } });
  return buildClientFinanceDashboardData(data, options);
}

export async function getClientFinance(clientIdOrCode, user) {
  const client = await Client.findOne(byIdOrCode(clientIdOrCode)).lean();
  if (!client) throw ApiError.notFound("Client not found");
  const data = await loadClientDataset({ user, clientId: client._id });
  const account = data.accounts.get(String(client._id));
  if (!account) throw ApiError.notFound("Client finance account not found");
  const promiseRows = data.promises.filter((promise) => String(promise.clientId) === String(client._id)).map((promise) => {
    const promisedAt = dateValue(promise.promisedDate);
    return {
      ...promise,
      id: String(promise._id),
      status: promise.status === "OPEN" && promisedAt && promisedAt < new Date()
        ? "OVERDUE"
        : promise.status,
    };
  });
  const invoices = data.bills.filter((bill) => String(bill.clientId) === String(client._id)).map((bill) => ({
    id: String(bill._id),
    code: bill.code,
    invoiceNumber: bill.invoiceNumber || "",
    workId: String(bill.workId),
    workCode: bill.workCode || "",
    status: bill.status,
    issueDate: bill.issueDate,
    totalPaise: Number(bill.totals?.grandTotalPaise || 0),
    creditNotesPaise: (bill.creditNotes || []).reduce((sum, note) => sum + Number(note.amountPaise || 0), 0),
    creditNotes: (bill.creditNotes || []).map((note) => ({
      noteNumber: note.noteNumber,
      amountPaise: note.amountPaise,
      reason: note.reason,
      issuedAt: note.issuedAt,
    })),
    outstandingBalancePaise: Math.max(0,
      Number(bill.totals?.grandTotalPaise || 0) -
      (bill.creditNotes || []).reduce((sum, note) => sum + Number(note.amountPaise || 0), 0) -
      (account.works.find((work) => work.workId === String(bill.workId))?.verifiedReceivedPaise || 0)
    ),
  }));
  const relevantWorkIds = new Set(account.works.map((work) => work.workId));
  const payments = data.paymentRecords.filter((record) =>
    String(record.clientId) === String(client._id) &&
    (!record.workId || relevantWorkIds.has(String(record.workId)))
  ).map((record) => ({
    id: String(record._id),
    code: record.code,
    workId: record.workId ? String(record.workId) : "",
    workCode: record.workCode || "",
    milestone: record.paymentMilestone,
    amountDuePaise: record.amountDuePaise,
    amountReceivedPaise: calculatePaymentRecordAmounts(record).verifiedReceivedPaise,
    dueDate: record.dueDate,
    transactions: (record.transactions || []).map((transaction) => ({
      ...transaction,
      id: String(transaction._id),
    })),
    auditHistory: record.auditHistory,
  }));
  return {
    client: {
      id: String(client._id),
      code: client.code,
      name: client.name,
      company: client.company || "",
      email: client.email || "",
      phone: client.phoneDisplay || client.phone,
      createdAt: client.createdAt,
    },
    account: {
      ...account,
    },
    works: account.works,
    invoices,
    payments,
    promises: promiseRows,
  };
}

export function buildFinanceReminders(accounts, promises, now = new Date()) {
  const reminders = [];
  for (const account of accounts.values()) {
    for (const work of account.works) {
      if (work.overdueAmountPaise > 0) {
        reminders.push({
          type: "OVERDUE_PAYMENT",
          clientId: account.clientId,
          clientName: account.clientName,
          workId: work.workId,
          workCode: work.workCode,
          amountPaise: work.overdueAmountPaise,
          dueDate: work.nextDuePayment?.dueDate || null,
        });
      }
    }
  }
  for (const promise of promises) {
    if (promise.status !== "OPEN" && promise.status !== "PARTIALLY_FULFILLED" && promise.status !== "OVERDUE") continue;
    const followUpDate = dateValue(promise.nextFollowUpDate || promise.promisedDate);
    if (!followUpDate || followUpDate > now) continue;
    reminders.push({
      type: "PROMISE_FOLLOW_UP",
      promiseId: String(promise._id),
      clientId: String(promise.clientId),
      clientName: promise.clientName,
      workId: String(promise.workId),
      workCode: promise.workCode || "",
      amountPaise: Math.max(0, Number(promise.promisedAmountPaise || 0) - Number(promise.fulfilledAmountPaise || 0)),
      dueDate: promise.nextFollowUpDate || promise.promisedDate,
    });
  }
  return reminders.sort((a, b) => Number(b.amountPaise) - Number(a.amountPaise));
}

export async function listFinanceReminders(user) {
  const { accounts, promises } = await loadClientDataset({ user });
  return buildFinanceReminders(accounts, promises);
}

export async function resolveFinanceClientId(clientIdOrCode) {
  const client = await Client.findOne(byIdOrCode(clientIdOrCode)).select("_id").lean();
  if (!client) throw ApiError.notFound("Client not found");
  return client._id;
}
