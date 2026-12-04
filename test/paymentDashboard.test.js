import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import mongoose from "mongoose";
import { createApp } from "../src/app.js";
import { Client } from "../src/models/Client.js";
import { FinalBill } from "../src/models/FinalBill.js";
import { Employee } from "../src/models/Employee.js";
import { PaymentRecord } from "../src/models/PaymentRecord.js";
import { Project } from "../src/models/Project.js";
import { Quotation } from "../src/models/Quotation.js";
import { User } from "../src/models/User.js";
import { Work } from "../src/models/Work.js";
import { signAccessToken } from "../src/utils/jwt.js";

const isolatedUri = process.env.PAYMENT_DASHBOARD_ISOLATED_MONGO_URI || "";
const safeUri = /^mongodb:\/\/(127\.0\.0\.1|localhost):27099\/payment_dashboard_test$/i.test(isolatedUri);

async function request(baseUrl, route, token) {
  const response = await fetch(`${baseUrl}${route}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  return { status: response.status, json: await response.json() };
}

test(
  "isolated payment dashboard aggregates, filters, paginates, and protects work financial data",
  { skip: safeUri ? false : "Set PAYMENT_DASHBOARD_ISOLATED_MONGO_URI to the isolated payment_dashboard_test database" },
  async (t) => {
    await mongoose.connect(isolatedUri);
    assert.equal(mongoose.connection.db.databaseName, "payment_dashboard_test");
    await mongoose.connection.db.dropDatabase();
    let server;
    t.after(async () => {
      if (server) {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
      }
      await mongoose.connection.db.dropDatabase();
      await mongoose.disconnect();
    });
    const admin = await User.create({
      name: "Synthetic Payment Admin",
      email: "payment-dashboard-admin@example.test",
      role: "MASTER_ADMIN",
      passwordHash: "test-only",
    });
    const employee = await User.create({
      name: "Synthetic Execution Employee",
      email: "payment-dashboard-exec@example.test",
      role: "EMPLOYEE",
      passwordHash: "test-only",
    });
    const employeeProfile = await Employee.create({
      name: employee.name,
      email: employee.email,
      phone: "919900009999",
      role: "Production Specialist",
    });
    employee.employee = employeeProfile._id;
    await employee.save();
    const adminToken = signAccessToken(admin);
    const employeeToken = signAccessToken(employee);
    const primaryClient = await Client.create({
      name: "Synthetic Dashboard Client",
      company: "Synthetic Dashboard Client",
      phone: "919900001001",
    });
    const secondaryClient = await Client.create({
      name: "Synthetic Secondary Client",
      company: "Synthetic Secondary Client",
      phone: "919900001002",
    });
    const project = await Project.create({
      name: "Synthetic Dashboard Project",
      clientId: primaryClient._id,
      clientName: primaryClient.company,
      deadline: new Date("2027-01-30T00:00:00.000Z"),
    });
    const quoteId = new mongoose.Types.ObjectId();
    const quote = await Quotation.create({
      _id: quoteId,
      quotationNumber: "QT-SYNTHETIC-DASHBOARD",
      clientId: primaryClient._id,
      clientDetails: { name: primaryClient.name, company: primaryClient.company },
      createdBy: admin._id,
      creationIdempotencyKey: "payment-dashboard-quote-synthetic",
      version: 1,
      status: "ACCEPTED",
      approvalStatus: "APPROVED",
      advancePaymentType: "PERCENTAGE",
      advancePaymentValue: 1000,
      lineItems: [{
        serviceName: "Synthetic work",
        quantityMilli: 1000,
        unit: "Project",
        unitRatePaise: 100000,
        discountBps: 0,
        taxRateBps: 0,
        subtotalPaise: 100000,
        discountPaise: 0,
        taxPaise: 0,
        totalPaise: 100000,
      }],
      totals: { subtotalPaise: 100000, discountPaise: 0, taxPaise: 0, grandTotalPaise: 100000 },
      validFrom: new Date("2026-01-01T00:00:00.000Z"),
      validUntil: new Date("2027-01-01T00:00:00.000Z"),
    });

    const makeWork = async ({
      title,
      status = "IN_PROGRESS",
      client = primaryClient,
      amount,
      quotation,
      projectId,
    }) => Work.create({
      clientId: client._id,
      clientName: client.company || client.name,
      title,
      service: "Synthetic service",
      deadline: new Date("2027-01-30T00:00:00.000Z"),
      status,
      projectId,
      ...(amount !== undefined ? {
        manualContractAmountPaise: amount,
        manualContractApprovedBy: admin._id,
        manualContractApprovedAt: new Date(),
      } : {}),
      ...(quotation ? {
        quotationId: quotation._id,
        quotationNumber: quotation.quotationNumber,
        quotationVersion: quotation.version,
        acceptedAmountPaise: quotation.totals.grandTotalPaise,
      } : {}),
    });
    const works = {};
    works.unpaid = await makeWork({ title: "Synthetic fully unpaid", amount: 1_000_000, projectId: project._id });
    works.advance = await makeWork({ title: "Synthetic advance paid", quotation: quote, projectId: project._id });
    works.partial = await makeWork({ title: "Synthetic partial installments", amount: 300_000 });
    works.full = await makeWork({ title: "Synthetic fully paid", amount: 100_000 });
    works.pending = await makeWork({ title: "Synthetic pending verification", amount: 200_000 });
    works.overdue = await makeWork({ title: "Synthetic overdue installment", amount: 100_000 });
    works.completed = await makeWork({ title: "Synthetic completed unpaid", amount: 100_000, status: "COMPLETED" });
    works.paidActive = await makeWork({ title: "Synthetic in-progress paid", amount: 100_000 });
    works.legacyBill = await makeWork({ title: "Synthetic legacy bill fallback" });
    works.reconcile = await makeWork({ title: "Synthetic contract bill conflict", amount: 1_000_000 });
    works.secondary = await makeWork({
      title: "Synthetic second client work",
      client: secondaryClient,
      amount: 50_000,
    });

    await FinalBill.create([
      {
        workId: works.legacyBill._id,
        clientId: primaryClient._id,
        clientName: primaryClient.company,
        customerDetails: { name: primaryClient.name },
        status: "APPROVED",
        totals: { subtotalPaise: 1_200_000, discountPaise: 0, taxPaise: 0, grandTotalPaise: 1_200_000 },
      },
      {
        workId: works.reconcile._id,
        clientId: primaryClient._id,
        clientName: primaryClient.company,
        customerDetails: { name: primaryClient.name },
        status: "APPROVED",
        totals: { subtotalPaise: 1_200_000, discountPaise: 0, taxPaise: 0, grandTotalPaise: 1_200_000 },
      },
    ]);

    const currentDate = new Date();
    const currentMonthDate = new Date(Date.UTC(currentDate.getUTCFullYear(), currentDate.getUTCMonth(), 2));
    const previousYearDate = new Date(Date.UTC(currentDate.getUTCFullYear() - 1, 5, 15));
    const makePayment = async (work, amountDuePaise, options = {}) => PaymentRecord.create({
      workId: work._id,
      workCode: work.code,
      clientId: work.clientId,
      clientName: work.clientName,
      approvedTotalPaise: work.acceptedAmountPaise || work.manualContractAmountPaise || amountDuePaise,
      paymentMilestone: options.milestone || "Synthetic installment",
      amountDuePaise,
      dueDate: options.dueDate,
      status: "UNPAID",
      transactions: options.transactions || [],
    });
    const verifiedTransaction = (amountPaise, paymentDate) => ({
      amountPaise,
      paymentDate,
      paymentMethod: "UPI",
      referenceId: "SYNTHETIC-REF",
      recordedBy: admin._id,
      recordedByName: admin.name,
      verificationStatus: "VERIFIED",
      verifiedBy: admin._id,
      verifiedByName: admin.name,
      verifiedAt: paymentDate,
    });
    const pendingTransaction = {
      amountPaise: 25_000,
      paymentDate: currentMonthDate,
      paymentMethod: "BANK_TRANSFER",
      recordedBy: employee._id,
      recordedByName: employee.name,
      verificationStatus: "PENDING_VERIFICATION",
    };
    const advanceRecord = await makePayment(works.advance, 100_000, {
      transactions: [verifiedTransaction(100_000, currentMonthDate)],
    });
    await makePayment(works.partial, 300_000, {
      transactions: [
        verifiedTransaction(100_000, new Date(Date.UTC(currentDate.getUTCFullYear(), 5, 10))),
        verifiedTransaction(100_000, new Date(Date.UTC(currentDate.getUTCFullYear(), 6, 10))),
        verifiedTransaction(50_000, new Date(Date.UTC(currentDate.getUTCFullYear(), 7, 10))),
        {
          ...verifiedTransaction(10_000, new Date(Date.UTC(currentDate.getUTCFullYear(), 7, 12))),
          entryType: "REVERSAL",
          reversalOfTransactionId: new mongoose.Types.ObjectId(),
        },
      ],
    });
    await makePayment(works.full, 100_000, {
      transactions: [verifiedTransaction(100_000, previousYearDate)],
    });
    await makePayment(works.pending, 200_000, { transactions: [pendingTransaction] });
    await makePayment(works.overdue, 100_000, {
      dueDate: new Date(Date.now() - 10 * 86_400_000),
    });
    await makePayment(works.completed, 100_000);
    await makePayment(works.paidActive, 100_000, {
      transactions: [verifiedTransaction(100_000, currentMonthDate)],
    });
    assert.ok(advanceRecord);

    const app = createApp();
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}/api`;
    const denied = await request(baseUrl, "/payments/dashboard", employeeToken);
    assert.equal(denied.status, 403);
    const all = await request(baseUrl, "/payments/dashboard?limit=100", adminToken);
    assert.equal(all.status, 200);
    assert.equal(all.json.data.items.length, 11);
    assert.equal(all.json.data.meta.totalWorkOrders, 11);
    assert.equal(all.json.data.summary.scope, "ALL_WORK_ORDERS");

    const rowsByTitle = new Map(all.json.data.items.map((row) => [row.title, row]));
    assert.equal(rowsByTitle.get("Synthetic fully unpaid").paymentStatus, "UNPAID");
    assert.equal(rowsByTitle.get("Synthetic partial installments").verifiedReceivedPaise, 240_000);
    assert.equal(rowsByTitle.get("Synthetic fully paid").paymentStatus, "FULLY_PAID");
    assert.equal(rowsByTitle.get("Synthetic pending verification").paymentStatus, "PENDING_VERIFICATION");
    assert.equal(rowsByTitle.get("Synthetic overdue installment").paymentStatus, "OVERDUE");
    assert.equal(rowsByTitle.get("Synthetic completed unpaid").workStatus, "COMPLETED");
    assert.equal(rowsByTitle.get("Synthetic in-progress paid").paymentStatus, "FULLY_PAID");
    assert.equal(rowsByTitle.get("Synthetic legacy bill fallback").contractValuePaise, 1_200_000);
    assert.equal(rowsByTitle.get("Synthetic legacy bill fallback").contractValueSource, "APPROVED_FINAL_BILL_FALLBACK");
    assert.equal(rowsByTitle.get("Synthetic legacy bill fallback").reconciliationRequired, false);
    assert.equal(rowsByTitle.get("Synthetic contract bill conflict").paymentStatus, "NEEDS_RECONCILIATION");
    assert.equal(rowsByTitle.get("Synthetic advance paid").reconciliationRequired, true);

    const summary = all.json.data.summary;
    assert.equal(summary.totalContractValuePaise, 4_250_000);
    assert.equal(summary.totalPendingVerificationPaise, 25_000);
    assert.equal(summary.totalOverduePaise, 100_000);
    assert.equal(summary.currentMonthCollectionsPaise, 200_000);

    const currentYearData = all.json.data.monthlyCollections;
    assert.equal(currentYearData[new Date().getUTCMonth()].amountPaise, 200_000);
    assert.equal(currentYearData[7].amountPaise, 40_000, "verified reversals reduce the month they are posted");
    const currentYear = all.json.data.collectionYear;
    const previousYear = await request(baseUrl, `/payments/dashboard?year=${currentYear - 1}`, adminToken);
    assert.equal(previousYear.json.data.monthlyCollections[5].amountPaise, 100_000);

    const pendingOnly = await request(baseUrl, "/payments/dashboard?pendingVerificationOnly=true", adminToken);
    assert.equal(pendingOnly.json.data.meta.total, 1);
    const overdueOnly = await request(baseUrl, "/payments/dashboard?overdueOnly=true", adminToken);
    assert.equal(overdueOnly.json.data.meta.total, 1);
    const reconciliation = await request(baseUrl, "/payments/dashboard?paymentStatus=NEEDS_RECONCILIATION", adminToken);
    assert.equal(reconciliation.json.data.items.length, 2);
    const clientFiltered = await request(
      baseUrl,
      `/payments/dashboard?clientId=${secondaryClient.id}`,
      adminToken
    );
    assert.equal(clientFiltered.json.data.meta.total, 1);
    const searched = await request(baseUrl, "/payments/dashboard?search=Legacy%20bill", adminToken);
    assert.equal(searched.json.data.meta.total, 1);
    const pageOne = await request(baseUrl, "/payments/dashboard?page=1&limit=2", adminToken);
    const pageTwo = await request(baseUrl, "/payments/dashboard?page=2&limit=2", adminToken);
    assert.equal(pageOne.json.data.items.length, 2);
    assert.equal(pageTwo.json.data.meta.page, 2);
    assert.notEqual(pageOne.json.data.items[0].workId, pageTwo.json.data.items[0].workId);
    const dateKey = currentMonthDate.toISOString().slice(0, 10);
    const dateFiltered = await request(
      baseUrl,
      `/payments/dashboard?from=${dateKey}&to=${dateKey}`,
      adminToken
    );
    assert.equal(dateFiltered.json.data.meta.total, 3);
  }
);
