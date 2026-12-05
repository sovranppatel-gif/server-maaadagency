import { FinalBill } from "../models/FinalBill.js";
import { PaymentRecord } from "../models/PaymentRecord.js";
import { Work } from "../models/Work.js";
import { calculatePaymentRecordAmounts } from "./financialCalculation.service.js";
import { quoteMilestoneFilter } from "./paymentSchedule.service.js";

export async function computeVerifiedPaymentSnapshot(workId, grandTotalPaise, creditNotes = []) {
  const work = await Work.findById(workId).select("_id quotationId quotationVersion").lean();
  const quotationMilestones = work ? quoteMilestoneFilter(work) : null;
  const records = await PaymentRecord.find({
    status: { $ne: "CANCELLED" },
    $or: [{ workId }, ...(quotationMilestones ? [quotationMilestones] : [])],
  })
    .sort({ createdAt: 1 })
    .lean();

  return buildVerifiedPaymentSnapshot({ records, grandTotalPaise, creditNotes });
}

export function buildVerifiedPaymentSnapshot({ records, grandTotalPaise, creditNotes = [] }) {
  let verifiedPaidPaise = 0;
  const references = [];
  for (const record of records) {
    const amounts = calculatePaymentRecordAmounts(record);
    verifiedPaidPaise += amounts.verifiedReceivedPaise;
    if (amounts.legacyVerifiedPaise > 0) {
      references.push({
        paymentCode: record.code,
        method: record.paymentMethod,
        referenceId: record.referenceId || "Verified",
        amountPaise: amounts.legacyVerifiedPaise,
        paymentDate: record.paymentDate,
      });
    }
    for (const transaction of (record.transactions || []).filter((item) => item.verificationStatus === "VERIFIED")) {
      references.push({
        paymentCode: record.code,
        method: transaction.paymentMethod || record.paymentMethod,
        referenceId: transaction.referenceId || (transaction.entryType === "REVERSAL" ? "Reversed" : "Verified"),
        amountPaise: transaction.entryType === "REVERSAL" ? -Number(transaction.amountPaise || 0) : Number(transaction.amountPaise || 0),
        paymentDate: transaction.paymentDate || record.paymentDate,
      });
    }
  }

  const creditNotesPaise = (creditNotes || []).reduce((total, note) => total + Number(note.amountPaise || 0), 0);
  const adjustedTotalPaise = Math.max(0, Number(grandTotalPaise || 0) - creditNotesPaise);
  const outstandingBalancePaise = Math.max(0, adjustedTotalPaise - verifiedPaidPaise);
  const paymentStatusLabel =
    outstandingBalancePaise === 0 && Number(grandTotalPaise || 0) > 0
      ? "FULLY_PAID"
      : verifiedPaidPaise > 0
        ? "PARTIALLY_PAID"
        : "UNPAID";

  return {
    verifiedPaidPaise,
    creditNotesPaise,
    adjustedTotalPaise,
    outstandingBalancePaise,
    paymentStatusLabel,
    references,
  };
}

export async function syncFinalBillPaymentSnapshot(workId) {
  if (!workId) return null;
  const bill = await FinalBill.findOne({ workId, status: { $ne: "CANCELLED" } });
  if (!bill) return null;
  const snapshot = await computeVerifiedPaymentSnapshot(
    bill.workId,
    bill.totals?.grandTotalPaise || 0,
    bill.creditNotes
  );
  const changed =
    bill.verifiedPaidPaise !== snapshot.verifiedPaidPaise ||
    bill.outstandingBalancePaise !== snapshot.outstandingBalancePaise ||
    bill.paymentStatusLabel !== snapshot.paymentStatusLabel ||
    JSON.stringify(bill.paymentReferences || []) !== JSON.stringify(snapshot.references);
  if (!changed) return bill;
  bill.verifiedPaidPaise = snapshot.verifiedPaidPaise;
  bill.outstandingBalancePaise = snapshot.outstandingBalancePaise;
  bill.paymentStatusLabel = snapshot.paymentStatusLabel;
  bill.paymentReferences = snapshot.references;
  await bill.save();
  return bill;
}
