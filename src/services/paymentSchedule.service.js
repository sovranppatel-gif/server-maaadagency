import { FinalBill } from "../models/FinalBill.js";
import { PaymentRecord } from "../models/PaymentRecord.js";
import { Quotation } from "../models/Quotation.js";
import { Work } from "../models/Work.js";
import { calculateWorkFinancials } from "./financialCalculation.service.js";
import { ApiError } from "../utils/ApiError.js";

function quoteMilestoneFilter(work) {
  if (!work.quotationId) return null;
  return {
    $and: [
      { quotationId: work.quotationId, workId: null },
      {
        $or: [
          { quotationVersion: work.quotationVersion },
          { quotationVersion: { $exists: false } },
        ],
      },
    ],
  };
}

export async function getWorkFinancialContext(work, { excludePaymentId } = {}) {
  const quoteRecords = quoteMilestoneFilter(work);
  const [quotation, finalBill, paymentRecords] = await Promise.all([
    work.quotationId ? Quotation.findById(work.quotationId).lean() : null,
    FinalBill.findOne({ workId: work._id, status: { $in: ["APPROVED", "ISSUED", "SENT"] } })
      .sort({ approvedAt: -1, createdAt: -1 })
      .lean(),
    PaymentRecord.find({
      status: { $ne: "CANCELLED" },
      $or: [
        { workId: work._id },
        ...(quoteRecords
          ? [quoteRecords]
          : []),
      ],
      ...(excludePaymentId ? { _id: { $ne: excludePaymentId } } : {}),
    }).lean(),
  ]);
  return calculateWorkFinancials({ work, quotation, finalBill, paymentRecords });
}

export { quoteMilestoneFilter };

export async function reserveQuotationScheduleDelta(quotationId, deltaPaise) {
  if (!Number.isSafeInteger(deltaPaise)) {
    throw ApiError.badRequest("Scheduled payment amount must be a whole number of paise");
  }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const quotation = await Quotation.findById(quotationId).lean();
    if (!quotation) throw ApiError.notFound("Quotation not found");
    const paymentRecords = await PaymentRecord.find({
      quotationId,
      workId: null,
      status: { $ne: "CANCELLED" },
    }).select("amountDuePaise").lean();
    const recordSchedulePaise = paymentRecords.reduce((sum, record) => sum + Number(record.amountDuePaise || 0), 0);
    const scheduledPaise = Number.isSafeInteger(quotation.financialScheduledPaise)
      ? quotation.financialScheduledPaise
      : recordSchedulePaise;
    const nextScheduledPaise = scheduledPaise + deltaPaise;
    const contractPaise = Number(quotation.totals?.grandTotalPaise || 0);
    if (nextScheduledPaise < 0 || nextScheduledPaise > contractPaise) {
      throw ApiError.conflict("Payment milestones cannot exceed the quotation total");
    }

    const revisionFilter = quotation.financialScheduleRevision == null
      ? { financialScheduleRevision: { $exists: false } }
      : { financialScheduleRevision: quotation.financialScheduleRevision };
    const scheduledFilter = quotation.financialScheduledPaise == null
      ? { financialScheduledPaise: { $exists: false } }
      : { financialScheduledPaise: quotation.financialScheduledPaise };
    const updated = await Quotation.findOneAndUpdate(
      { _id: quotation._id, $and: [revisionFilter, scheduledFilter] },
      quotation.financialScheduledPaise == null
        ? { $set: { financialScheduledPaise: nextScheduledPaise }, $inc: { financialScheduleRevision: 1 } }
        : { $inc: { financialScheduledPaise: deltaPaise, financialScheduleRevision: 1 } },
      { new: true }
    );
    if (updated) return updated;
  }
  throw ApiError.conflict("Quotation payment schedule changed concurrently; reload and retry");
}
export async function reserveWorkScheduleDelta(workId, deltaPaise) {
  if (!Number.isSafeInteger(deltaPaise)) {
    throw ApiError.badRequest("Scheduled payment amount must be a whole number of paise");
  }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const work = await Work.findById(workId).lean();
    if (!work) throw ApiError.notFound("Work order not found");
    const financials = await getWorkFinancialContext(work);
    if (!financials.contractValuePaise) {
      throw ApiError.conflict("An approved contract value or approved final bill is required before scheduling payments");
    }

    const scheduledPaise = Number.isSafeInteger(work.financialScheduledPaise)
      ? work.financialScheduledPaise
      : financials.totalMilestonesDuePaise;
    const nextScheduledPaise = scheduledPaise + deltaPaise;
    if (nextScheduledPaise < 0) {
      throw ApiError.conflict("Scheduled payment total cannot be negative");
    }
    if (nextScheduledPaise > financials.contractValuePaise) {
      throw ApiError.conflict("Payment milestones cannot exceed the approved contract value");
    }

    const revisionFilter = work.financialScheduleRevision == null
      ? { financialScheduleRevision: { $exists: false } }
      : { financialScheduleRevision: work.financialScheduleRevision };
    const query = {
      _id: work._id,
      $and: [
        revisionFilter,
        work.financialScheduledPaise == null
          ? { financialScheduledPaise: { $exists: false } }
          : { financialScheduledPaise: work.financialScheduledPaise },
        ...(deltaPaise > 0 && work.financialScheduledPaise != null
          ? [{ financialScheduledPaise: { $lte: financials.contractValuePaise - deltaPaise } }]
          : []),
      ],
    };
    const update = work.financialScheduledPaise == null
      ? { $set: { financialScheduledPaise: nextScheduledPaise }, $inc: { financialScheduleRevision: 1 } }
      : { $inc: { financialScheduledPaise: deltaPaise, financialScheduleRevision: 1 } };
    const reserved = await Work.findOneAndUpdate(query, update, { new: true });
    if (reserved) return financials;
  }
  throw ApiError.conflict("Payment schedule changed concurrently; reload and retry");
}
