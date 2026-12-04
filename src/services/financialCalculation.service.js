const APPROVED_BILL_STATUSES = new Set(["APPROVED", "ISSUED", "SENT"]);

function paise(value) {
  const amount = Number(value);
  return Number.isSafeInteger(amount) && amount >= 0 ? amount : 0;
}

function transactionKind(transaction) {
  return transaction.entryType || "PAYMENT";
}

export function calculateQuotationAdvancePaise({ type, value, unit, totalPaise }) {
  const amount = Number(value);
  if (!Number.isSafeInteger(totalPaise) || totalPaise < 0 || !Number.isSafeInteger(amount) || amount < 0) {
    throw new RangeError("Quotation advance values must be non-negative integer paise or basis points");
  }
  if (type === "NONE" || amount === 0) return 0;
  if (type === "PERCENTAGE") {
    if (unit !== "BASIS_POINTS" || amount > 10_000) {
      throw new RangeError("Percentage advances must use basis points and cannot exceed 100%");
    }
    const calculated = (BigInt(totalPaise) * BigInt(amount) + 5_000n) / 10_000n;
    if (calculated > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RangeError("Calculated advance exceeds the supported currency range");
    }
    return Number(calculated);
  }
  if (type === "FIXED_INR") {
    if (unit !== "PAISE" || amount > totalPaise) {
      throw new RangeError("Fixed advances must use paise and cannot exceed the quotation total");
    }
    return amount;
  }
  throw new RangeError("Unsupported quotation advance type");
}

export function calculatePaymentRecordAmounts(record, now = new Date()) {
  const transactions = Array.isArray(record.transactions) ? record.transactions : [];
  let verifiedPaymentsPaise = 0;
  let verifiedReversalsPaise = 0;
  let pendingVerificationPaise = 0;
  let rejectedPaymentsPaise = 0;

  for (const transaction of transactions) {
    const amount = paise(transaction.amountPaise);
    const kind = transactionKind(transaction);
    if (transaction.verificationStatus === "VERIFIED") {
      if (kind === "REVERSAL") verifiedReversalsPaise += amount;
      else verifiedPaymentsPaise += amount;
    } else if (transaction.verificationStatus === "PENDING_VERIFICATION" && kind === "PAYMENT") {
      pendingVerificationPaise += amount;
    } else if (transaction.verificationStatus === "REJECTED" && kind === "PAYMENT") {
      rejectedPaymentsPaise += amount;
    }
  }

  const netTransactionPaise = Math.max(0, verifiedPaymentsPaise - verifiedReversalsPaise);
  const hasLegacyVerification = Boolean(record.verifiedBy) || record.verificationStatus === "VERIFIED";
  const storedReceivedPaise = hasLegacyVerification ? paise(record.amountReceivedPaise) : 0;
  const legacyVerifiedPaise = record.legacyVerifiedAmountPaise == null
    ? Math.max(0, storedReceivedPaise - netTransactionPaise)
    : paise(record.legacyVerifiedAmountPaise);
  const verifiedReceivedPaise = legacyVerifiedPaise + netTransactionPaise;
  const duePaise = paise(record.amountDuePaise);
  const dueDate = record.dueDate ? new Date(record.dueDate) : null;
  const isOverdue = Boolean(dueDate && !Number.isNaN(dueDate.getTime()) && dueDate < now);

  let status = "UNPAID";
  if (record.status === "CANCELLED") status = "CANCELLED";
  else if (duePaise > 0 && verifiedReceivedPaise >= duePaise) status = "PAID";
  else if (verifiedReceivedPaise > 0) status = "PARTIALLY_PAID";
  else if (isOverdue) status = "OVERDUE";

  let verificationStatus = "NONE";
  if (pendingVerificationPaise > 0) verificationStatus = "PENDING_VERIFICATION";
  else if (verifiedReceivedPaise > 0) verificationStatus = "VERIFIED";
  else if (rejectedPaymentsPaise > 0) verificationStatus = "REJECTED";

  return {
    duePaise,
    verifiedReceivedPaise,
    pendingVerificationPaise,
    rejectedPaymentsPaise,
    legacyVerifiedPaise,
    remainingPaise: Math.max(0, duePaise - verifiedReceivedPaise),
    status,
    verificationStatus,
  };
}

export function syncPaymentRecordAmounts(record) {
  const amounts = calculatePaymentRecordAmounts(record);
  record.legacyVerifiedAmountPaise = amounts.legacyVerifiedPaise;
  record.amountReceivedPaise = amounts.verifiedReceivedPaise;
  record.status = amounts.status;
  record.verificationStatus = amounts.verificationStatus;

  const latestVerified = [...(record.transactions || [])]
    .reverse()
    .find((transaction) => transaction.verificationStatus === "VERIFIED");
  if (latestVerified) {
    record.paymentDate = latestVerified.paymentDate || record.paymentDate;
    record.paymentMethod = latestVerified.paymentMethod || record.paymentMethod;
    record.referenceId = latestVerified.referenceId || record.referenceId;
    record.verifiedBy = latestVerified.verifiedBy || record.verifiedBy;
    record.verifiedByName = latestVerified.verifiedByName || record.verifiedByName;
    record.verifiedAt = latestVerified.verifiedAt || record.verifiedAt;
  }
  return amounts;
}

function quotationVersionAmount(work, quotation) {
  if (!work.quotationId) return 0;
  const version = Number(work.quotationVersion);
  const snapshot = Array.isArray(quotation?.versions)
    ? quotation.versions.find((item) => Number(item.version) === version)
    : null;
  if (snapshot?.status === "ACCEPTED") return paise(snapshot.totals?.grandTotalPaise);
  if (Number(quotation?.version) === version && quotation?.status === "ACCEPTED") {
    return paise(quotation.totals?.grandTotalPaise);
  }
  return 0;
}

export function resolveWorkContractValue({ work, quotation, finalBill }) {
  const acceptedAmountPaise = paise(work.acceptedAmountPaise);
  const quotationSnapshotAmountPaise = quotationVersionAmount(work, quotation);
  const acceptedQuotationValuePaise = acceptedAmountPaise || quotationSnapshotAmountPaise;
  const approvedManualValuePaise =
    work.manualContractApprovedAt && work.manualContractApprovedBy
      ? paise(work.manualContractAmountPaise)
      : 0;
  const billIsApproved = Boolean(
    finalBill && APPROVED_BILL_STATUSES.has(finalBill.status)
  );
  const approvedFinalBillValuePaise = billIsApproved
    ? paise(finalBill.totals?.grandTotalPaise)
    : null;

  let contractValuePaise = 0;
  let contractValueSource = "UNSPECIFIED";
  if (work.quotationId && acceptedQuotationValuePaise > 0) {
    contractValuePaise = acceptedQuotationValuePaise;
    contractValueSource = "ACCEPTED_QUOTATION";
  } else if (!work.quotationId && approvedManualValuePaise > 0) {
    contractValuePaise = approvedManualValuePaise;
    contractValueSource = "APPROVED_MANUAL";
  } else if (approvedFinalBillValuePaise > 0) {
    contractValuePaise = approvedFinalBillValuePaise;
    contractValueSource = "APPROVED_FINAL_BILL_FALLBACK";
  }

  const contractBillVariancePaise =
    approvedFinalBillValuePaise != null && contractValueSource !== "APPROVED_FINAL_BILL_FALLBACK"
      ? approvedFinalBillValuePaise - contractValuePaise
      : null;

  return {
    contractValuePaise,
    contractValueSource,
    acceptedQuotationValuePaise,
    approvedManualValuePaise,
    approvedFinalBillValuePaise,
    contractBillVariancePaise,
    reconciliationRequired: contractBillVariancePaise != null && contractBillVariancePaise !== 0,
    acceptedQuotationAmountMismatch: Boolean(
      work.quotationId &&
      acceptedAmountPaise > 0 &&
      quotationSnapshotAmountPaise > 0 &&
      acceptedAmountPaise !== quotationSnapshotAmountPaise
    ),
  };
}

export function calculateWorkFinancials({ work, quotation, finalBill, paymentRecords, now = new Date() }) {
  const contract = resolveWorkContractValue({ work, quotation, finalBill });
  let scheduledPaise = 0;
  let verifiedReceivedPaise = 0;
  let pendingVerificationPaise = 0;
  let overdueScheduledPaise = 0;
  let scheduledOutstandingPaise = 0;
  let nextDuePayment = null;

  for (const record of paymentRecords) {
    if (record.status === "CANCELLED") continue;
    const amounts = calculatePaymentRecordAmounts(record, now);
    scheduledPaise += amounts.duePaise;
    verifiedReceivedPaise += amounts.verifiedReceivedPaise;
    pendingVerificationPaise += amounts.pendingVerificationPaise;
    scheduledOutstandingPaise += amounts.remainingPaise;

    const dueDate = record.dueDate ? new Date(record.dueDate) : null;
    if (
      amounts.remainingPaise > 0 &&
      dueDate &&
      !Number.isNaN(dueDate.getTime()) &&
      dueDate < now
    ) {
      overdueScheduledPaise += amounts.remainingPaise;
    }
    if (amounts.remainingPaise > 0 && !nextDuePayment) {
      nextDuePayment = {
        id: String(record._id || record.id),
        code: record.code,
        paymentMilestone: record.paymentMilestone,
        remainingPaise: amounts.remainingPaise,
        dueDate: record.dueDate,
      };
    }
  }

  const outstandingBalancePaise = contract.contractValuePaise > 0
    ? Math.max(0, contract.contractValuePaise - verifiedReceivedPaise)
    : scheduledOutstandingPaise;
  const unscheduledRemainingPaise = contract.contractValuePaise > 0
    ? Math.max(0, contract.contractValuePaise - scheduledPaise)
    : null;
  const scheduledOverContractPaise = contract.contractValuePaise > 0
    ? Math.max(0, scheduledPaise - contract.contractValuePaise)
    : 0;
  const paymentCompletionPercent = contract.contractValuePaise > 0
    ? Math.min(100, Math.round((verifiedReceivedPaise / contract.contractValuePaise) * 100))
    : 0;

  return {
    ...contract,
    totalMilestonesDuePaise: scheduledPaise,
    verifiedReceivedPaise,
    pendingVerificationPaise,
    outstandingBalancePaise,
    scheduledOutstandingPaise,
    overdueScheduledPaise,
    unscheduledRemainingPaise,
    scheduledOverContractPaise,
    nextDuePayment,
    paymentCompletionPercent,
  };
}

export function summarizePaymentRecords(records, now = new Date()) {
  const summary = {
    totalDuePaise: 0,
    totalReceivedPaise: 0,
    totalPendingVerificationPaise: 0,
    outstandingPaise: 0,
    overdueAmountPaise: 0,
    overdueCount: 0,
    unpaidCount: 0,
    paidCount: 0,
  };

  for (const record of records) {
    if (record.status === "CANCELLED") continue;
    const amounts = calculatePaymentRecordAmounts(record, now);
    summary.totalDuePaise += amounts.duePaise;
    summary.totalReceivedPaise += amounts.verifiedReceivedPaise;
    summary.totalPendingVerificationPaise += amounts.pendingVerificationPaise;
    summary.outstandingPaise += amounts.remainingPaise;
    const dueDate = record.dueDate ? new Date(record.dueDate) : null;
    const overdue = amounts.remainingPaise > 0 && dueDate && !Number.isNaN(dueDate.getTime()) && dueDate < now;
    if (overdue) {
      summary.overdueCount += 1;
      summary.overdueAmountPaise += amounts.remainingPaise;
    } else if (amounts.status === "UNPAID" || amounts.status === "PARTIALLY_PAID") {
      summary.unpaidCount += 1;
    }
    if (amounts.status === "PAID") summary.paidCount += 1;
  }

  return summary;
}

export function summarizeVerifiedCollectionsByMonth(records, year) {
  const monthlyPaise = Array.from({ length: 12 }, () => 0);
  for (const record of records) {
    for (const transaction of record.transactions || []) {
      if (transaction.verificationStatus !== "VERIFIED") continue;
      const date = transaction.paymentDate ? new Date(transaction.paymentDate) : null;
      if (!date || Number.isNaN(date.getTime()) || date.getUTCFullYear() !== year) continue;
      const amount = paise(transaction.amountPaise);
      monthlyPaise[date.getUTCMonth()] += transactionKind(transaction) === "REVERSAL"
        ? -amount
        : amount;
    }
  }
  return monthlyPaise;
}
