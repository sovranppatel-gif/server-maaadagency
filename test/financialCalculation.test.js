import test from "node:test";
import assert from "node:assert/strict";
import {
  calculatePaymentRecordAmounts,
  calculateQuotationAdvancePaise,
  calculateWorkFinancials,
} from "../src/services/financialCalculation.service.js";
import { quotationSchemas } from "../src/validators/index.js";

test("quotation advances use the frontend's explicit basis-point and paise payload units", () => {
  const validFrom = new Date().toISOString();
  const validUntil = new Date(Date.now() + 86_400_000).toISOString();
  const lineItems = [{
    serviceName: "Synthetic service",
    quantityMilli: 1000,
    unit: "Service",
    unitRatePaise: 5_000_000,
    discountBps: 0,
    taxRateBps: 0,
  }];
  const percentagePayload = {
    validFrom,
    validUntil,
    lineItems,
    advancePaymentType: "PERCENTAGE",
    advancePaymentValue: 1000,
    advancePaymentValueUnit: "BASIS_POINTS",
  };
  const fixedPayload = {
    ...percentagePayload,
    advancePaymentType: "FIXED_INR",
    advancePaymentValue: 500_000,
    advancePaymentValueUnit: "PAISE",
  };

  assert.equal(quotationSchemas.draft.safeParse(percentagePayload).success, true);
  assert.equal(quotationSchemas.draft.safeParse(fixedPayload).success, true);
  assert.equal(calculateQuotationAdvancePaise({
    type: "PERCENTAGE",
    value: 1000,
    unit: "BASIS_POINTS",
    totalPaise: 5_000_000,
  }), 500_000);
  assert.equal(calculateQuotationAdvancePaise({
    type: "PERCENTAGE",
    value: 2500,
    unit: "BASIS_POINTS",
    totalPaise: 3_540_000,
  }), 885_000);
  assert.equal(calculateQuotationAdvancePaise({
    type: "FIXED_INR",
    value: 500_000,
    unit: "PAISE",
    totalPaise: 5_000_000,
  }), 500_000);
  assert.equal(calculateQuotationAdvancePaise({
    type: "PERCENTAGE",
    value: 0,
    unit: "BASIS_POINTS",
    totalPaise: 5_000_000,
  }), 0);
  assert.throws(() => calculateQuotationAdvancePaise({
    type: "PERCENTAGE",
    value: 1001,
    unit: "PAISE",
    totalPaise: 5_000_000,
  }), /basis points/);
  assert.throws(() => calculateQuotationAdvancePaise({
    type: "FIXED_INR",
    value: 5_000_001,
    unit: "PAISE",
    totalPaise: 5_000_000,
  }), /cannot exceed/);
});

test("only verified net transactions contribute to collected amounts", () => {
  const record = {
    amountDuePaise: 1_000_000,
    amountReceivedPaise: 0,
    dueDate: new Date("2025-01-01T00:00:00.000Z"),
    transactions: [
      { entryType: "PAYMENT", amountPaise: 600_000, verificationStatus: "VERIFIED" },
      { entryType: "PAYMENT", amountPaise: 300_000, verificationStatus: "PENDING_VERIFICATION" },
      { entryType: "PAYMENT", amountPaise: 100_000, verificationStatus: "REJECTED" },
      { entryType: "REVERSAL", amountPaise: 100_000, verificationStatus: "VERIFIED" },
    ],
  };
  const amounts = calculatePaymentRecordAmounts(record, new Date("2025-02-01T00:00:00.000Z"));
  assert.equal(amounts.verifiedReceivedPaise, 500_000);
  assert.equal(amounts.pendingVerificationPaise, 300_000);
  assert.equal(amounts.rejectedPaymentsPaise, 100_000);
  assert.equal(amounts.remainingPaise, 500_000);
  assert.equal(amounts.status, "PARTIALLY_PAID");
});

test("approved bill fallback and contract reconciliation avoid adding bill and contract values", () => {
  const legacy = calculateWorkFinancials({
    work: { _id: "legacy", status: "IN_PROGRESS" },
    finalBill: { status: "APPROVED", totals: { grandTotalPaise: 1_200_000 } },
    paymentRecords: [{
      _id: "milestone",
      status: "UNPAID",
      amountDuePaise: 500_000,
      amountReceivedPaise: 0,
      dueDate: new Date("2025-01-01T00:00:00.000Z"),
      transactions: [
        { amountPaise: 200_000, verificationStatus: "VERIFIED" },
        { amountPaise: 50_000, verificationStatus: "PENDING_VERIFICATION" },
      ],
    }],
    now: new Date("2025-02-01T00:00:00.000Z"),
  });
  assert.equal(legacy.contractValuePaise, 1_200_000);
  assert.equal(legacy.contractValueSource, "APPROVED_FINAL_BILL_FALLBACK");
  assert.equal(legacy.totalMilestonesDuePaise, 500_000);
  assert.equal(legacy.verifiedReceivedPaise, 200_000);
  assert.equal(legacy.pendingVerificationPaise, 50_000);
  assert.equal(legacy.outstandingBalancePaise, 1_000_000);
  assert.equal(legacy.overdueScheduledPaise, 300_000);
  assert.equal(legacy.unscheduledRemainingPaise, 700_000);

  const reconciled = calculateWorkFinancials({
    work: { _id: "quoted", quotationId: "quote", quotationVersion: 1, acceptedAmountPaise: 1_000_000 },
    quotation: {
      versions: [{ version: 1, status: "ACCEPTED", totals: { grandTotalPaise: 1_000_000 } }],
    },
    finalBill: { status: "APPROVED", totals: { grandTotalPaise: 1_200_000 } },
    paymentRecords: [],
  });
  assert.equal(reconciled.contractValuePaise, 1_000_000);
  assert.equal(reconciled.contractBillVariancePaise, 200_000);
  assert.equal(reconciled.reconciliationRequired, true);
});
