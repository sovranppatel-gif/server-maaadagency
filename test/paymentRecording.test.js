import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import mongoose from "mongoose";
import { createApp } from "../src/app.js";
import { Client } from "../src/models/Client.js";
import { Employee } from "../src/models/Employee.js";
import { FileAsset } from "../src/models/FileAsset.js";
import { PaymentRecord } from "../src/models/PaymentRecord.js";
import { User } from "../src/models/User.js";
import { Work } from "../src/models/Work.js";
import { signAccessToken } from "../src/utils/jwt.js";

const isolatedUri = process.env.PAYMENT_RECORDING_ISOLATED_MONGO_URI || "";
const safeUri = /^mongodb:\/\/(127\.0\.0\.1|localhost):27099\/payment_recording_test$/i.test(isolatedUri);

async function request(baseUrl, route, token, body) {
  const response = await fetch(`${baseUrl}${route}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: await response.json() };
}

test(
  "isolated payment recording, proof privacy, review, reversal and role protections",
  { skip: safeUri ? false : "Set PAYMENT_RECORDING_ISOLATED_MONGO_URI to the isolated payment_recording_test database" },
  async (t) => {
    await mongoose.connect(isolatedUri);
    assert.equal(mongoose.connection.db.databaseName, "payment_recording_test");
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
      email: "payment-recording-admin@example.test",
      role: "MASTER_ADMIN",
    });
    const sales = await User.create({
      name: "Synthetic Payment Sales",
      email: "payment-recording-sales@example.test",
      role: "EMPLOYEE",
    });
    const salesProfile = await Employee.create({
      name: sales.name,
      email: sales.email,
      phone: "919900008001",
      role: "Sales Executive",
      department: "Sales",
    });
    sales.employee = salesProfile._id;
    await sales.save();
    const execution = await User.create({
      name: "Synthetic Payment Execution",
      email: "payment-recording-execution@example.test",
      role: "EMPLOYEE",
    });
    const executionProfile = await Employee.create({
      name: execution.name,
      email: execution.email,
      phone: "919900008002",
      role: "Production Specialist",
      department: "Production",
    });
    execution.employee = executionProfile._id;
    await execution.save();
    const adminToken = signAccessToken(admin);
    const salesToken = signAccessToken(sales);
    const executionToken = signAccessToken(execution);
    const limitedAdmin = await User.create({
      name: "Synthetic Limited Admin",
      email: "payment-recording-limited-admin@example.test",
      role: "ADMIN",
    });
    const limitedAdminToken = signAccessToken(limitedAdmin);
    const client = await Client.create({
      name: "Synthetic Payment Client",
      company: "Synthetic Payment Client",
      phone: "919900008003",
    });
    const work = await Work.create({
      clientId: client._id,
      clientName: client.company,
      salesEmployeeId: salesProfile._id,
      title: "Synthetic Payment Work",
      service: "Synthetic service",
      status: "IN_PROGRESS",
      deadline: new Date("2027-01-30T00:00:00.000Z"),
      manualContractAmountPaise: 100_000,
      manualContractApprovedBy: admin._id,
      manualContractApprovedAt: new Date(),
    });
    const payment = await PaymentRecord.create({
      workId: work._id,
      workCode: work.code,
      clientId: client._id,
      clientName: client.company,
      salesEmployeeId: salesProfile._id,
      approvedTotalPaise: 100_000,
      paymentMilestone: "Synthetic advance",
      amountDuePaise: 50_000,
    });

    const app = createApp();
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}/api`;
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7ZkAAAAASUVORK5CYII=",
      "base64"
    );
    const form = new FormData();
    form.append("proof", new Blob([png], { type: "image/png" }), "synthetic-proof.png");
    const proofResponse = await fetch(`${baseUrl}/payments/work/${work._id}/proofs`, {
      method: "POST",
      headers: { Authorization: `Bearer ${salesToken}` },
      body: form,
    });
    const proofJson = await proofResponse.json();
    assert.equal(proofResponse.status, 201);
    const proofId = proofJson.data.id;
    const proofAsset = await FileAsset.findById(proofId).lean();
    assert.equal(proofAsset.purpose, "PAYMENT_PROOF");
    assert.equal(proofAsset.isPublic, false);

    const deniedUpload = await fetch(`${baseUrl}/payments/work/${work._id}/proofs`, {
      method: "POST",
      headers: { Authorization: `Bearer ${executionToken}` },
      body: form,
    });
    assert.equal(deniedUpload.status, 404);
    const publicDirect = await fetch(`${baseUrl.replace("/api", "")}/uploads/${proofAsset.storedName}`);
    assert.equal(publicDirect.status, 404);
    assert.equal((await fetch(`${baseUrl}/files/${proofId}/download`, {
      headers: { Authorization: `Bearer ${executionToken}` },
    })).status, 404);
    assert.equal((await fetch(`${baseUrl}/files/${proofId}/download`, {
      headers: { Authorization: `Bearer ${limitedAdminToken}` },
    })).status, 404);
    assert.equal((await fetch(`${baseUrl}/files/${proofId}/download`, {
      headers: { Authorization: `Bearer ${salesToken}` },
    })).status, 200);
    assert.equal((await fetch(`${baseUrl}/files/${proofId}/download`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })).status, 200);
    const invalidProofForm = new FormData();
    invalidProofForm.append("proof", new Blob(["not a PNG"], { type: "image/png" }), "invalid.png");
    const invalidProofResponse = await fetch(`${baseUrl}/payments/work/${work._id}/proofs`, {
      method: "POST",
      headers: { Authorization: `Bearer ${salesToken}` },
      body: invalidProofForm,
    });
    assert.equal(invalidProofResponse.status, 400);

    const salesSubmissionBody = {
      amountPaise: 30_000,
      paymentType: "ADVANCE",
      paymentMethod: "UPI",
      referenceId: "SYNTHETIC-UPI-01",
      proofAssetId: proofId,
      notes: "Synthetic payment receipt",
      idempotencyKey: "synthetic-payment-submit-01",
    };
    const salesSubmission = await request(baseUrl, `/payments/${payment._id}/transactions`, salesToken, salesSubmissionBody);
    assert.equal(salesSubmission.status, 201);
    const transaction = salesSubmission.json.data.transactions[0];
    assert.equal(transaction.verificationStatus, "PENDING_VERIFICATION");
    assert.equal(transaction.proofAssetId, proofId);
    assert.equal(salesSubmission.json.data.amountReceivedPaise, 0);
    assert.equal((await request(baseUrl, `/payments/${payment._id}/transactions`, salesToken, salesSubmissionBody)).status, 200);
    assert.equal((await request(baseUrl, `/payments/${payment._id}/transactions`, salesToken, {
      ...salesSubmissionBody,
      referenceId: "DIFFERENT-REFERENCE",
    })).status, 409);

    const overpayment = await request(baseUrl, `/payments/${payment._id}/transactions`, adminToken, {
      amountPaise: 25_000,
      paymentType: "PARTIAL",
      paymentMethod: "CASH",
      verifyNow: true,
      idempotencyKey: "synthetic-payment-over-limit-01",
    });
    assert.equal(overpayment.status, 409);

    const pending = await request(baseUrl, "/payments/pending-transactions?limit=100", adminToken);
    assert.equal(pending.status, 200);
    assert.equal(pending.json.data.length, 1);
    assert.equal(pending.json.data[0].transaction.id, transaction.id);
    assert.equal((await request(baseUrl, "/payments/pending-transactions", executionToken)).status, 403);
    assert.equal((await request(baseUrl, `/payments/${payment._id}/transactions/${transaction.id}/verify`, salesToken, {
      decision: "VERIFY",
    })).status, 403);
    assert.equal((await request(baseUrl, `/payments/${payment._id}/transactions/${transaction.id}/verify`, adminToken, {
      decision: "REJECT",
      sendReceiptEmail: false,
    })).status, 422);

    const verified = await request(baseUrl, `/payments/${payment._id}/transactions/${transaction.id}/verify`, adminToken, {
      decision: "VERIFY",
      sendReceiptEmail: false,
    });
    assert.equal(verified.status, 200);
    assert.equal(verified.json.data.amountReceivedPaise, 30_000);
    assert.equal((await request(baseUrl, "/payments/pending-transactions", adminToken)).json.data.length, 0);

    const immediate = await request(baseUrl, `/payments/${payment._id}/transactions`, adminToken, {
      amountPaise: 20_000,
      paymentType: "FINAL",
      paymentMethod: "BANK_TRANSFER",
      verifyNow: true,
      idempotencyKey: "synthetic-payment-final-01",
    });
    assert.equal(immediate.status, 201);
    const verifiedFinal = immediate.json.data.transactions.at(-1);
    const reversed = await request(baseUrl, `/payments/${payment._id}/transactions/${verifiedFinal.id}/reverse`, adminToken, {
      amountPaise: 5_000,
      reason: "Synthetic reconciliation correction",
      idempotencyKey: "synthetic-payment-reversal-01",
    });
    assert.equal(reversed.status, 200);
    assert.equal(reversed.json.data.transactions.at(-1).entryType, "REVERSAL");
    assert.equal(reversed.json.data.amountReceivedPaise, 45_000);

    const unscheduled = await request(baseUrl, `/payments/work/${work._id}/transactions`, adminToken, {
      amountPaise: 10_000,
      paymentType: "PARTIAL",
      paymentMethod: "CHEQUE",
      idempotencyKey: "synthetic-payment-unscheduled-01",
    });
    assert.equal(unscheduled.status, 201);
    assert.equal(unscheduled.json.data.amountDuePaise, 0);
    assert.equal(unscheduled.json.data.transactions[0].verificationStatus, "PENDING_VERIFICATION");
    assert.equal((await PaymentRecord.findOne({ sourceKey: `unscheduled-work-payments:${work._id}` })).amountDuePaise, 0);
    const unscheduledTransaction = unscheduled.json.data.transactions[0];
    assert.equal((await request(baseUrl, `/payments/${unscheduled.json.data.id}/transactions/${unscheduledTransaction.id}/verify`, adminToken, {
      decision: "REJECT",
      rejectionReason: "Synthetic proof mismatch",
      sendReceiptEmail: false,
    })).status, 200);
    assert.equal((await request(baseUrl, "/payments/pending-transactions", adminToken)).json.data.length, 0);
    const conflictingRequests = await Promise.all([
      request(baseUrl, `/payments/work/${work._id}/transactions`, adminToken, {
        amountPaise: 30_000,
        paymentMethod: "CASH",
        idempotencyKey: "synthetic-concurrent-work-payment-01",
      }),
      request(baseUrl, `/payments/work/${work._id}/transactions`, adminToken, {
        amountPaise: 30_000,
        paymentMethod: "CASH",
        idempotencyKey: "synthetic-concurrent-work-payment-02",
      }),
    ]);
    assert.deepEqual(conflictingRequests.map((item) => item.status).sort(), [201, 409]);
    assert.equal((await request(baseUrl, `/payments/work/${work._id}`, executionToken)).status, 403);
  }
);
