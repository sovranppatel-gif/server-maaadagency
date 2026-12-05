import { FinalBill } from "../models/FinalBill.js";
import { PaymentPromise } from "../models/PaymentPromise.js";
import { PaymentRecord } from "../models/PaymentRecord.js";
import { Quotation } from "../models/Quotation.js";
import { calculatePaymentRecordAmounts } from "./financialCalculation.service.js";

function inRange(value, from, to) {
  if (!value) return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date >= from && date <= to;
}

export async function getFinancialAnalytics({ from, to }) {
  const start = from ? new Date(`${from}T00:00:00.000Z`) : new Date(0);
  const end = to ? new Date(`${to}T23:59:59.999Z`) : new Date();
  const now = new Date();
  const [paymentRecords, bills, quotations, promises] = await Promise.all([
    PaymentRecord.find({ status: { $ne: "CANCELLED" } }).lean(),
    FinalBill.find({ status: { $in: ["ISSUED", "SENT"] } }).lean(),
    Quotation.find({}).select("status customerDecisionStatus totals.grandTotalPaise").lean(),
    PaymentPromise.find({ status: { $in: ["OPEN", "PARTIALLY_FULFILLED", "OVERDUE"] } })
      .select("status promisedAmountPaise fulfilledAmountPaise promisedDate nextFollowUpDate")
      .lean(),
  ]);

  let netCollectionsInRangePaise = 0;
  let pendingVerificationPaise = 0;
  let overdueScheduledPaise = 0;
  for (const record of paymentRecords) {
    const amounts = calculatePaymentRecordAmounts(record, now);
    pendingVerificationPaise += amounts.pendingVerificationPaise;
    const dueDate = record.dueDate ? new Date(record.dueDate) : null;
    if (dueDate && dueDate < now && amounts.remainingPaise > 0) {
      overdueScheduledPaise += amounts.remainingPaise;
    }
    if (amounts.legacyVerifiedPaise > 0 && inRange(record.paymentDate, start, end)) {
      netCollectionsInRangePaise += amounts.legacyVerifiedPaise;
    }
    for (const transaction of record.transactions || []) {
      if (transaction.verificationStatus !== "VERIFIED" || !inRange(transaction.paymentDate, start, end)) continue;
      netCollectionsInRangePaise += transaction.entryType === "REVERSAL"
        ? -Number(transaction.amountPaise || 0)
        : Number(transaction.amountPaise || 0);
    }
  }

  let invoicedValueInRangePaise = 0;
  let invoicesIssuedInRange = 0;
  let currentInvoiceOutstandingPaise = 0;
  for (const bill of bills) {
    const invoiceDate = bill.issuedAt || bill.issueDate;
    currentInvoiceOutstandingPaise += Number(bill.outstandingBalancePaise || 0);
    if (inRange(invoiceDate, start, end)) {
      invoicesIssuedInRange += 1;
      invoicedValueInRangePaise += Number(bill.totals?.grandTotalPaise || 0);
    }
  }

  let quotationPipelinePaise = 0;
  let acceptedQuotationValuePaise = 0;
  for (const quote of quotations) {
    const value = Number(quote.totals?.grandTotalPaise || 0);
    if (["PENDING_APPROVAL", "SENT"].includes(quote.status)) quotationPipelinePaise += value;
    if (quote.customerDecisionStatus === "ACCEPTED" || quote.status === "ACCEPTED") {
      acceptedQuotationValuePaise += value;
    }
  }

  let duePromiseCount = 0;
  let duePromiseAmountPaise = 0;
  for (const promise of promises) {
    const followUpDate = promise.nextFollowUpDate || promise.promisedDate;
    if (!inRange(followUpDate, start, end)) continue;
    const remaining = Math.max(0, Number(promise.promisedAmountPaise || 0) - Number(promise.fulfilledAmountPaise || 0));
    if (remaining > 0) {
      duePromiseCount += 1;
      duePromiseAmountPaise += remaining;
    }
  }

  return {
    periodFrom: from || null,
    periodTo: to || null,
    netCollectionsInRangePaise: Math.max(0, netCollectionsInRangePaise),
    invoicedValueInRangePaise,
    invoicesIssuedInRange,
    currentInvoiceOutstandingPaise,
    overdueScheduledPaise,
    pendingVerificationPaise,
    quotationPipelinePaise,
    acceptedQuotationValuePaise,
    duePromiseCount,
    duePromiseAmountPaise,
    profitabilityAvailable: false,
  };
}
