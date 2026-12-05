import test from "node:test";
import assert from "node:assert/strict";
import {
  buildClientFinanceDashboardData,
  buildFinanceReminders,
} from "../src/services/clientFinance.service.js";

test("finance reminder queue emits each due promise once across client accounts", () => {
  const accounts = new Map([
    ["client-1", { clientId: "client-1", works: [] }],
    ["client-2", { clientId: "client-2", works: [] }],
  ]);
  const promises = [{
    _id: "promise-1",
    clientId: "client-1",
    clientName: "Synthetic Client",
    workId: "work-1",
    workCode: "WK-1",
    promisedAmountPaise: 10000,
    fulfilledAmountPaise: 2500,
    promisedDate: new Date("2025-01-01T00:00:00.000Z"),
    status: "OPEN",
  }];

  const reminders = buildFinanceReminders(accounts, promises, new Date("2025-01-02T00:00:00.000Z"));

  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].promiseId, "promise-1");
  assert.equal(reminders[0].amountPaise, 7500);
});

test("dashboard finance reconciles verified reversals and keeps aging buckets exclusive", () => {
  const now = new Date("2026-12-05T07:51:00.000Z");
  const clientId = "client-1";
  const workId = "work-1";
  const quotationId = "quote-1";
  const paymentDate = now;
  const record = {
    _id: "payment-1",
    clientId,
    clientName: "Synthetic Client",
    workId,
    amountDuePaise: 7000,
    paymentMilestone: "Deposit",
    dueDate: new Date(now.getTime() - 40 * 86_400_000),
    transactions: [
      { _id: "txn-1", entryType: "PAYMENT", amountPaise: 4000, paymentDate, paymentMethod: "BANK_TRANSFER", verificationStatus: "VERIFIED" },
      { _id: "txn-2", entryType: "REVERSAL", amountPaise: 500, paymentDate, verificationStatus: "VERIFIED" },
      { _id: "txn-3", entryType: "PAYMENT", amountPaise: 500, paymentDate, verificationStatus: "PENDING_VERIFICATION", proofUrl: "/private-proof" },
      { _id: "txn-4", entryType: "PAYMENT", amountPaise: 1000, paymentDate, verificationStatus: "REJECTED" },
    ],
  };
  const work = {
    _id: workId,
    clientId,
    quotationId,
    quotationVersion: 1,
    employeeId: "employee-1",
    status: "IN_PROGRESS",
    title: "Website project",
  };
  const acceptedQuote = (id, version, amountPaise) => ({
    _id: id,
    version,
    status: "ACCEPTED",
    customerDecisionStatus: "ACCEPTED",
    customerDecisionVerificationStatus: "VERIFIED",
    customerDecision: { decidedAt: now },
    totals: { grandTotalPaise: amountPaise },
  });
  const firstQuote = acceptedQuote(quotationId, 1, 10000);
  firstQuote.versions = [{ version: 1, status: "ACCEPTED", totals: { grandTotalPaise: 10000 } }];
  const pendingQuote = acceptedQuote("quote-pending", 1, 50000);
  pendingQuote.customerDecisionVerificationStatus = "PENDING_VERIFICATION";
  const reversalAfterPriorCollection = {
    _id: "payment-reversal",
    clientId,
    clientName: "Synthetic Client",
    workId,
    amountDuePaise: 0,
    paymentDate,
    transactions: [
      { _id: "txn-reversal-only", entryType: "REVERSAL", amountPaise: 6000, paymentDate, verificationStatus: "VERIFIED" },
    ],
  };
  const data = {
    accounts: new Map([[clientId, {
      clientId,
      clientName: "Synthetic Client",
      totalContractValuePaise: 10000,
      verifiedReceivedPaise: 3500,
      outstandingBalancePaise: 6500,
      overdueAmountPaise: 3500,
      pendingVerificationPaise: 500,
      works: [{ workId, outstandingBalancePaise: 6500, reconciliationRequired: false }],
    }]]),
    works: [work],
    quotations: [firstQuote, acceptedQuote("quote-2", 1, 25000), pendingQuote],
    paymentRecords: [record, reversalAfterPriorCollection],
  };

  const result = buildClientFinanceDashboardData(data, {
    from: "2026-12-01",
    to: "2026-12-05",
    now,
  });

  assert.equal(result.summary.verifiedCollectionsPaise, 3500);
  assert.equal(result.summary.periodCollectionsPaise, -2500);
  assert.equal(result.summary.currentMonthCollectionsPaise, -2500);
  assert.equal(result.summary.pendingVerificationPaise, 500);
  assert.equal(result.summary.pendingVerificationCount, 1);
  assert.equal(result.aging.days31To60Paise, 3500);
  assert.equal(result.aging.unscheduledOutstandingPaise, 3000);
  assert.equal(
    Object.values(result.aging).reduce((sum, amount) => sum + amount, 0),
    result.summary.outstandingBalancePaise
  );
  assert.equal(result.monthlyPerformance[0].acceptedContractValuePaise, 35000);
  assert.equal(result.monthlyPerformance[0].collectionsPaise, -2500);
  assert.equal(result.acceptedAwaitingWorkAssignment, 1);
  assert.equal(result.recentPayments.length, 5);
  assert.equal("proofUrl" in result.recentPayments.find((payment) => payment.id.endsWith("txn-3")), false);
});
