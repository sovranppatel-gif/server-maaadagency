import { Counter } from "../models/Counter.js";
import { FinalBill } from "../models/FinalBill.js";
import { PaymentReceipt } from "../models/PaymentReceipt.js";
import { PaymentRecord } from "../models/PaymentRecord.js";
import { loadAgencyBillingDetails, resolveBillingLogoPath } from "../services/billingSettings.service.js";
import { generatePaymentReceiptPdf } from "../services/paymentReceiptPdf.service.js";
import { getPaymentReceiptStatus } from "../services/paymentReceiptStatus.service.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendCreated, sendSuccess } from "../utils/apiResponse.js";
import { buildMeta, escapeRegex, getPagination } from "../utils/query.js";
import { q } from "../middleware/validate.js";

function mapReceipt(doc) {
  const { _id, ...rest } = doc;
  return { id: String(_id), ...rest };
}

function receiptStatusPipeline(status) {
  const pipeline = [
    {
      $lookup: {
        from: "paymentrecords",
        let: { recordId: "$paymentRecordId", transactionId: "$paymentTransactionId" },
        pipeline: [
          { $match: { $expr: { $eq: ["$_id", "$$recordId"] } } },
          { $unwind: "$transactions" },
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ["$transactions.entryType", "REVERSAL"] },
                  { $eq: ["$transactions.verificationStatus", "VERIFIED"] },
                  { $eq: ["$transactions.reversalOfTransactionId", "$$transactionId"] },
                ],
              },
            },
          },
          { $group: { _id: null, amountPaise: { $sum: "$transactions.amountPaise" } } },
        ],
        as: "reversalSummary",
      },
    },
    {
      $addFields: {
        reversedAmountPaise: { $ifNull: [{ $arrayElemAt: ["$reversalSummary.amountPaise", 0] }, 0] },
      },
    },
    {
      $addFields: {
        status: {
          $cond: [
            { $gte: ["$reversedAmountPaise", "$amountPaise"] },
            "REVERSED",
            { $cond: [{ $gt: ["$reversedAmountPaise", 0] }, "PARTIALLY_REVERSED", "ISSUED"] },
          ],
        },
      },
    },
    { $project: { reversalSummary: 0 } },
  ];
  if (status) pipeline.push({ $match: { status } });
  return pipeline;
}

async function getReceiptWithStatus(receipt) {
  const record = await PaymentRecord.findById(receipt.paymentRecordId).select("transactions").lean();
  const status = getPaymentReceiptStatus(receipt, record?.transactions);
  return { ...receipt.toJSON(), ...status };
}

export const listReceipts = asyncHandler(async (req, res) => {
  const query = q(req);
  const { page, limit, skip } = getPagination(query, { defaultLimit: 25 });
  const match = {};
  if (query.search) {
    const search = new RegExp(escapeRegex(query.search), "i");
    match.$or = [
      { receiptNumber: search },
      { clientName: search },
      { workCode: search },
      { invoiceNumber: search },
      { referenceId: search },
    ];
  }
  const pipeline = [
    { $match: match },
    ...receiptStatusPipeline(query.status),
    {
      $facet: {
        items: [{ $sort: { issuedAt: -1, _id: -1 } }, { $skip: skip }, { $limit: limit }],
        total: [{ $count: "count" }],
      },
    },
  ];
  const [result] = await PaymentReceipt.aggregate(pipeline);
  const items = (result?.items || []).map((item) => mapReceipt(item));
  const total = result?.total?.[0]?.count || 0;
  return sendSuccess(res, items, { meta: buildMeta({ page, limit, total }) });
});

export const listEligibleTransactions = asyncHandler(async (req, res) => {
  const query = q(req);
  const { page, limit, skip } = getPagination(query, { defaultLimit: 25 });
  const match = {
    status: { $ne: "CANCELLED" },
    "transactions.entryType": "PAYMENT",
    "transactions.verificationStatus": "VERIFIED",
  };
  const search = query.search ? new RegExp(escapeRegex(query.search), "i") : null;
  const pipeline = [
    { $match: match },
    { $unwind: "$transactions" },
    {
      $match: {
        "transactions.entryType": "PAYMENT",
        "transactions.verificationStatus": "VERIFIED",
        ...(search
          ? {
              $or: [
                { code: search },
                { clientName: search },
                { workCode: search },
                { "transactions.referenceId": search },
              ],
            }
          : {}),
      },
    },
    {
      $lookup: {
        from: "paymentreceipts",
        let: { recordId: "$_id", transactionId: "$transactions._id" },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ["$paymentRecordId", "$$recordId"] },
                  { $eq: ["$paymentTransactionId", "$$transactionId"] },
                ],
              },
            },
          },
          { $limit: 1 },
        ],
        as: "receipt",
      },
    },
    { $match: { "receipt.0": { $exists: false } } },
    {
      $project: {
        paymentRecordId: "$_id",
        paymentCode: "$code",
        transactionId: "$transactions._id",
        clientName: 1,
        workCode: 1,
        amountPaise: "$transactions.amountPaise",
        paymentDate: "$transactions.paymentDate",
        paymentMethod: "$transactions.paymentMethod",
        referenceId: "$transactions.referenceId",
        verifiedAt: "$transactions.verifiedAt",
      },
    },
    {
      $facet: {
        items: [{ $sort: { paymentDate: -1, transactionId: -1 } }, { $skip: skip }, { $limit: limit }],
        total: [{ $count: "count" }],
      },
    },
  ];
  const [result] = await PaymentRecord.aggregate(pipeline);
  const items = (result?.items || []).map((item) => ({
    ...item,
    paymentRecordId: String(item.paymentRecordId),
    transactionId: String(item.transactionId),
  }));
  const total = result?.total?.[0]?.count || 0;
  return sendSuccess(res, items, { meta: buildMeta({ page, limit, total }) });
});

export const createReceipt = asyncHandler(async (req, res) => {
  const { paymentId, transactionId } = req.params;
  const existing = await PaymentReceipt.findOne({
    paymentRecordId: paymentId,
    paymentTransactionId: transactionId,
  });
  if (existing) return sendSuccess(res, await getReceiptWithStatus(existing));

  const record = await PaymentRecord.findById(paymentId);
  if (!record) throw ApiError.notFound("Payment record not found");
  const transaction = record.transactions.id(transactionId);
  if (!transaction || transaction.entryType !== "PAYMENT") {
    throw ApiError.notFound("Payment transaction not found");
  }
  if (transaction.verificationStatus !== "VERIFIED") {
    throw ApiError.conflict("Receipts can only be issued for verified payments");
  }

  const [{ details: agencyDetails }, bill] = await Promise.all([
    loadAgencyBillingDetails(),
    record.workId
      ? FinalBill.findOne({ workId: record.workId, status: { $in: ["ISSUED", "SENT"] } }).sort({ issuedAt: -1 }).lean()
      : null,
  ]);
  const year = new Date().getFullYear();
  const sequence = await Counter.next(`payment_receipt_${year}`);
  const receiptNumber = `RCP-${year}-${String(sequence).padStart(5, "0")}`;
  const data = {
    receiptNumber,
    paymentRecordId: record._id,
    paymentTransactionId: transaction._id,
    clientId: record.clientId,
    clientName: record.clientName,
    workId: record.workId,
    workCode: record.workCode,
    invoiceId: bill?._id,
    invoiceNumber: bill?.invoiceNumber || "",
    amountPaise: transaction.amountPaise,
    paymentMethod: transaction.paymentMethod || record.paymentMethod,
    paymentDate: transaction.paymentDate || record.paymentDate || new Date(),
    referenceId: transaction.referenceId || "",
    verifiedByName: transaction.verifiedByName || record.verifiedByName || "",
    verifiedAt: transaction.verifiedAt || record.verifiedAt || new Date(),
    agencyDetails,
    issuedBy: req.user._id,
    issuedByName: req.user.name || "Master Admin",
    issuedAt: new Date(),
  };

  let receipt;
  try {
    receipt = await PaymentReceipt.create(data);
  } catch (error) {
    if (error?.code !== 11000) throw error;
    receipt = await PaymentReceipt.findOne({
      paymentRecordId: paymentId,
      paymentTransactionId: transactionId,
    });
    if (!receipt) throw error;
    return sendSuccess(res, await getReceiptWithStatus(receipt));
  }
  return sendCreated(res, await getReceiptWithStatus(receipt));
});

export const getReceipt = asyncHandler(async (req, res) => {
  const receipt = await PaymentReceipt.findById(req.params.id);
  if (!receipt) throw ApiError.notFound("Receipt not found");
  return sendSuccess(res, await getReceiptWithStatus(receipt));
});

export const getReceiptPdf = asyncHandler(async (req, res) => {
  const receipt = await PaymentReceipt.findById(req.params.id);
  if (!receipt) throw ApiError.notFound("Receipt not found");
  const withStatus = await getReceiptWithStatus(receipt);
  const logoPath = await resolveBillingLogoPath(withStatus.agencyDetails);
  const pdf = await generatePaymentReceiptPdf({
    receipt: withStatus,
    status: withStatus.status,
    reversedAmountPaise: withStatus.reversedAmountPaise,
    logoPath,
  });
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${receipt.receiptNumber}.pdf"`);
  return res.send(pdf);
});
