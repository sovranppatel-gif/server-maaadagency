import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import mongoose from "mongoose";
import { createApp } from "../src/app.js";
import { User } from "../src/models/User.js";
import { Employee } from "../src/models/Employee.js";
import { Client } from "../src/models/Client.js";
import { Work } from "../src/models/Work.js";
import { FileAsset } from "../src/models/FileAsset.js";
import { Notification } from "../src/models/Notification.js";
import { PaymentRecord } from "../src/models/PaymentRecord.js";
import { FinalBill } from "../src/models/FinalBill.js";
import { signAccessToken } from "../src/utils/jwt.js";
import { UPLOAD_ROOT } from "../src/middleware/upload.js";
import fs from "node:fs/promises";
import path from "node:path";

const isolatedUri = process.env.WORK_EXECUTION_ISOLATED_MONGO_URI || "";
const safeUri = /^mongodb:\/\/(127\.0\.0\.1|localhost):27099\/work_execution_test$/i.test(isolatedUri);

async function request(baseUrl, method, route, { token, body, form } = {}) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(form ? { body: form } : {}),
  });
  const json = await response.json().catch(() => null);
  return { status: response.status, json, response };
}

test(
  "isolated work execution workflow, submission versions, and private file access",
  { skip: safeUri ? false : "Set WORK_EXECUTION_ISOLATED_MONGO_URI to the isolated work_execution_test database" },
  async (t) => {
    await mongoose.connect(isolatedUri);
    assert.equal(mongoose.connection.db.databaseName, "work_execution_test");
    await mongoose.connection.db.dropDatabase();
    await Promise.all([User.syncIndexes(), Employee.syncIndexes(), Client.syncIndexes(), Work.syncIndexes(), FileAsset.syncIndexes()]);

    const server = http.createServer(createApp());
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const uploadedNames = [];
    const traversalSentinelPath = path.resolve(UPLOAD_ROOT, "..", "phase05d-path-traversal-sentinel.txt");

    t.after(async () => {
      for (const name of uploadedNames) {
        try {
          await fs.unlink(path.join(UPLOAD_ROOT, path.basename(name)));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
      try {
        await fs.unlink(traversalSentinelPath);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      await mongoose.connection.db.dropDatabase();
      await mongoose.disconnect();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    });

    const passwordHash = await User.hashPassword("Phase05D-Test-Only!");
    const admin = await User.create({
      name: "Synthetic Master Admin",
      email: "work-exec-admin@example.test",
      role: "MASTER_ADMIN",
      passwordHash,
    });
    const adminToken = signAccessToken(admin);
    const employeeUser = await User.create({
      name: "Synthetic Execution Employee",
      email: "work-exec-employee@example.test",
      role: "EMPLOYEE",
      passwordHash,
    });
    const employee = await Employee.create({
      name: employeeUser.name,
      role: "Production Specialist",
      email: employeeUser.email,
      phone: "9800505101",
      department: "Production",
      isActive: true,
    });
    employeeUser.employee = employee._id;
    await employeeUser.save();
    const otherUser = await User.create({
      name: "Synthetic Other Employee",
      email: "work-exec-other@example.test",
      role: "EMPLOYEE",
      passwordHash,
    });
    const otherEmployee = await Employee.create({
      name: otherUser.name,
      role: "Designer",
      email: otherUser.email,
      phone: "9800505102",
      department: "Graphic Design",
      isActive: true,
    });
    otherUser.employee = otherEmployee._id;
    await otherUser.save();
    const client = await Client.create({
      name: "Synthetic Work Client",
      company: "Synthetic Work Client",
      phone: "9800505103",
    });
    const originalDeadline = new Date(Date.now() + 5 * 86_400_000);
    const created = await request(baseUrl, "POST", "/api/works", {
      token: adminToken,
      body: {
        clientId: String(client._id),
        title: "PHASE05D synthetic execution workflow",
        description: "Synthetic E2E test only.",
        scope: "Synthetic production scope.",
        deliverables: "Synthetic preview and report.",
        service: "Design",
        priority: "HIGH",
        deadline: originalDeadline.toISOString(),
      },
    });
    assert.equal(created.status, 201);
    const workId = created.json.data.id;
    const assignment = await request(baseUrl, "POST", `/api/works/${workId}/assign`, {
      token: adminToken,
      body: { employeeId: String(employee._id) },
    });
    assert.equal(assignment.status, 200);
    assert.equal(assignment.json.data.status, "ASSIGNED");
    const checklistSetup = await request(baseUrl, "PUT", `/api/works/${workId}/checklist`, {
      token: adminToken,
      body: {
        checklistProgressEnabled: true,
        items: [
          { title: "Synthetic production task", required: true, displayOrder: 0 },
          { title: "Synthetic quality check", required: true, displayOrder: 1 },
        ],
      },
    });
    assert.equal(checklistSetup.status, 200);
    const work = await Work.findById(workId);
    const employeeToken = signAccessToken(employeeUser);
    const otherToken = signAccessToken(otherUser);
    const unrelatedWork = await request(baseUrl, "POST", "/api/works", {
      token: adminToken,
      body: {
        clientId: String(client._id),
        title: "PHASE05D unrelated synthetic financial fixture",
        service: "Design",
        priority: "LOW",
        deadline: originalDeadline.toISOString(),
        employeeId: String(otherEmployee._id),
        manualContractAmountPaise: 10000,
      },
    });
    assert.equal(unrelatedWork.status, 201);
    await Work.findByIdAndUpdate(unrelatedWork.json.data.id, {
      salesEmployeeId: employee._id,
    });
    const unrelatedPayment = await request(baseUrl, "POST", "/api/payments", {
      token: adminToken,
      body: {
        workId: unrelatedWork.json.data.id,
        paymentMilestone: "Synthetic unrelated milestone",
        amountDuePaise: 10000,
        sendRequestEmail: false,
      },
    });
    assert.equal(unrelatedPayment.status, 201);
    await PaymentRecord.findByIdAndUpdate(unrelatedPayment.json.data.id, {
      salesEmployeeId: employee._id,
    });
    const employeePayments = await request(baseUrl, "GET", "/api/payments", { token: employeeToken });
    assert.equal(employeePayments.status, 200);
    assert.equal(employeePayments.json.data.length, 0, "execution employee must not see another employee's financial records");
    const employeePromises = await request(baseUrl, "GET", "/api/payments/promises", { token: employeeToken });
    assert.equal(employeePromises.status, 200);
    assert.equal(employeePromises.json.data.length, 0, "execution employee must not see payment promises");
    const adminPayments = await request(baseUrl, "GET", "/api/payments", { token: adminToken });
    assert.ok(adminPayments.json.data.some((item) => item.id === unrelatedPayment.json.data.id));
    const unrelatedPaymentDetails = await request(
      baseUrl,
      "GET",
      `/api/payments/work/${unrelatedWork.json.data.id}`,
      { token: employeeToken }
    );
    assert.equal(unrelatedPaymentDetails.status, 403);
    const unrelatedBillDetails = await request(
      baseUrl,
      "GET",
      `/api/bills/work/${unrelatedWork.json.data.id}`,
      { token: employeeToken }
    );
    assert.equal(unrelatedBillDetails.status, 403);
    assert.equal(
      (await request(baseUrl, "GET", `/api/payments/work/${workId}`, { token: employeeToken })).status,
      403,
      "assigned execution employees must not receive payment ledger amounts"
    );
    assert.equal(
      (await request(baseUrl, "GET", `/api/bills/work/${workId}`, { token: employeeToken })).status,
      403,
      "assigned execution employees must not receive final bill amounts"
    );
    const employeeCreatePayment = await request(baseUrl, "POST", "/api/payments", {
      token: employeeToken,
      body: {
        workId,
        paymentMilestone: "Unauthorized synthetic milestone",
        amountDuePaise: 10000,
      },
    });
    assert.equal(employeeCreatePayment.status, 403);
    const employeeTransaction = await request(
      baseUrl,
      "POST",
      `/api/payments/${unrelatedPayment.json.data.id}/transactions`,
      {
        token: employeeToken,
        body: {
          amountPaise: 1000,
          paymentMethod: "UPI",
          idempotencyKey: "phase05d-execution-tx-001",
        },
      }
    );
    assert.equal(employeeTransaction.status, 403);
    const started = await request(baseUrl, "PATCH", `/api/works/${workId}/progress`, {
      token: employeeToken,
      body: { start: true },
    });
    assert.equal(started.status, 200);
    assert.equal(started.json.data.status, "IN_PROGRESS");

    const missingChecklist = await request(baseUrl, "POST", `/api/works/${workId}/submissions`, {
      token: employeeToken,
      body: { summary: "Should be blocked until required work is complete." },
    });
    assert.equal(missingChecklist.status, 400, "required checklist items must gate submission");

    const firstItemId = String(work.checklist[0]._id);
    const unauthorizedToggle = await request(baseUrl, "PATCH", `/api/works/${workId}/checklist/${firstItemId}`, {
      token: otherToken,
      body: { completed: true },
    });
    assert.equal(unauthorizedToggle.status, 404, "another employee must not update this checklist");

    const firstToggle = await request(baseUrl, "PATCH", `/api/works/${workId}/checklist/${firstItemId}`, {
      token: employeeToken,
      body: { completed: true },
    });
    assert.equal(firstToggle.status, 200);
    assert.equal(firstToggle.json.data.progress, 50, "checklist should calculate progress");

    const blocker = await request(baseUrl, "POST", `/api/works/${workId}/blocker`, {
      token: employeeToken,
      body: { category: "Technical issue", description: "Synthetic blocker for test." },
    });
    assert.equal(blocker.status, 200);
    const resolved = await request(baseUrl, "POST", `/api/works/${workId}/blocker/resolve`, {
      token: adminToken,
      body: { resolutionNote: "Synthetic blocker resolved." },
    });
    assert.equal(resolved.status, 200);
    assert.equal(resolved.json.data.blocker.status, "RESOLVED");

    const requestedDeadline = new Date(Date.now() + 12 * 86_400_000).toISOString();
    const extension = await request(baseUrl, "POST", `/api/works/${workId}/deadline-extension`, {
      token: employeeToken,
      body: { requestedDeadline, reason: "Synthetic verification schedule." },
    });
    assert.equal(extension.status, 200);
    const extensionId = extension.json.data.deadlineExtensions[0].id;
    const duplicateExtension = await request(baseUrl, "POST", `/api/works/${workId}/deadline-extension`, {
      token: employeeToken,
      body: { requestedDeadline, reason: "Duplicate synthetic request." },
    });
    assert.equal(duplicateExtension.status, 409);

    const extensionReview = await request(
      baseUrl,
      "POST",
      `/api/works/${workId}/deadline-extension/${extensionId}`,
      { token: adminToken, body: { decision: "APPROVE", reviewNote: "Synthetic approval." } }
    );
    assert.equal(extensionReview.status, 200, "nested requestId must survive route validation");
    assert.equal(new Date(extensionReview.json.data.deadline).toISOString(), new Date(requestedDeadline).toISOString());
    assert.ok(new Date(extensionReview.json.data.deadline) > originalDeadline);

    const secondItemId = String(work.checklist[1]._id);
    const secondToggle = await request(baseUrl, "PATCH", `/api/works/${workId}/checklist/${secondItemId}`, {
      token: employeeToken,
      body: { completed: true },
    });
    assert.equal(secondToggle.status, 200);
    assert.equal(secondToggle.json.data.progress, 100);

    const uploadForm = new FormData();
    uploadForm.append("files", new Blob(["synthetic deliverable"], { type: "text/plain" }), "phase05d-deliverable.txt");
    const upload = await request(baseUrl, "POST", `/api/files/work/${workId}`, {
      token: employeeToken,
      form: uploadForm,
    });
    assert.equal(upload.status, 201);
    const uploadedFile = upload.json.data[0];
    uploadedNames.push(uploadedFile.storedName);
    assert.equal(uploadedFile.url, `/api/files/${uploadedFile.id}/download`);
    const storedFile = await FileAsset.findById(uploadedFile.id).lean();
    assert.equal(storedFile.url, uploadedFile.url, "persisted file metadata must use the authenticated URL");

    const ownDownload = await request(baseUrl, "GET", uploadedFile.url, { token: employeeToken });
    assert.equal(ownDownload.status, 200);
    const adminDownload = await request(baseUrl, "GET", uploadedFile.url, { token: adminToken });
    assert.equal(adminDownload.status, 200);
    const otherDownload = await request(baseUrl, "GET", uploadedFile.url, { token: otherToken });
    assert.equal(otherDownload.status, 404);
    const anonymousDownload = await request(baseUrl, "GET", uploadedFile.url);
    assert.equal(anonymousDownload.status, 401);
    const publicUrlDownload = await fetch(`${baseUrl}/uploads/${uploadedFile.storedName}`);
    assert.equal(publicUrlDownload.status, 404, "private work files must not be served by the public static route");

    await fs.writeFile(traversalSentinelPath, "synthetic path traversal sentinel");
    const fileForTraversalTest = await FileAsset.findById(uploadedFile.id);
    const originalStoredName = fileForTraversalTest.storedName;
    fileForTraversalTest.storedName = `..${path.sep}phase05d-path-traversal-sentinel.txt`;
    await fileForTraversalTest.save();
    const traversalAttempt = await request(baseUrl, "GET", uploadedFile.url, { token: employeeToken });
    assert.equal(traversalAttempt.status, 404);
    fileForTraversalTest.storedName = originalStoredName;
    await fileForTraversalTest.save();

    const invalidForm = new FormData();
    invalidForm.append("files", new Blob(["not allowed"], { type: "application/x-msdownload" }), "invalid.exe");
    const invalidFile = await request(baseUrl, "POST", `/api/files/work/${workId}`, {
      token: employeeToken,
      form: invalidForm,
    });
    assert.equal(invalidFile.status, 400);
    const oversizedForm = new FormData();
    oversizedForm.append(
      "files",
      new Blob([Buffer.alloc(15 * 1024 * 1024 + 1)], { type: "text/plain" }),
      "phase05d-oversized.txt"
    );
    const oversizedFile = await request(baseUrl, "POST", `/api/files/work/${workId}`, {
      token: employeeToken,
      form: oversizedForm,
    });
    assert.equal(oversizedFile.status, 413, "uploads over 15 MB must be rejected");

    const submissionBody = {
      summary: "Synthetic submission version one.",
      completedDeliverables: "Synthetic preview",
      externalLinks: [{ label: "Preview", url: "https://example.test/phase05d-preview" }],
      fileIds: [uploadedFile.id],
    };
    const v1 = await request(baseUrl, "POST", `/api/works/${workId}/submissions`, {
      token: employeeToken,
      body: submissionBody,
    });
    assert.equal(v1.status, 200);
    assert.equal(v1.json.data.submissions.length, 1);
    assert.equal(v1.json.data.submissions[0].version, 1);
    const duplicateSubmission = await request(baseUrl, "POST", `/api/works/${workId}/submissions`, {
      token: employeeToken,
      body: submissionBody,
    });
    assert.equal(duplicateSubmission.status, 409);

    const requestChanges = await request(baseUrl, "POST", `/api/works/${workId}/submissions/review`, {
      token: adminToken,
      body: { submissionId: v1.json.data.submissions[0].id, decision: "CHANGES_REQUESTED", feedback: "Revise the synthetic preview." },
    });
    assert.equal(requestChanges.status, 200);
    assert.equal(requestChanges.json.data.status, "CHANGES_REQUESTED");
    const v2 = await request(baseUrl, "POST", `/api/works/${workId}/submissions`, {
      token: employeeToken,
      body: { ...submissionBody, summary: "Synthetic submission version two." },
    });
    assert.equal(v2.status, 200);
    assert.equal(v2.json.data.submissions.length, 2);
    assert.deepEqual(v2.json.data.submissions.map((item) => item.version), [1, 2]);

    const approve = await request(baseUrl, "POST", `/api/works/${workId}/submissions/review`, {
      token: adminToken,
      body: { submissionId: v2.json.data.submissions[1].id, decision: "APPROVE", feedback: "Synthetic version approved." },
    });
    assert.equal(approve.status, 200);
    assert.equal(approve.json.data.submissions[0].reviewStatus, "CHANGES_REQUESTED");
    assert.equal(approve.json.data.submissions[1].reviewStatus, "APPROVED");
    const billsBeforeCompletion = await FinalBill.countDocuments();
    const completed = await request(baseUrl, "POST", `/api/works/${workId}/complete`, { token: adminToken });
    assert.equal(completed.status, 200);
    assert.equal(completed.json.data.status, "COMPLETED");
    const persistedWork = await Work.findById(workId);
    assert.equal(persistedWork.submissions.length, 2, "both versions must persist after completion");
    assert.equal(await Notification.countDocuments({ href: { $regex: persistedWork.code } }) > 0, true);
    assert.equal(await PaymentRecord.countDocuments(), 1, "work completion must not create payments");
    assert.equal(await FinalBill.countDocuments(), billsBeforeCompletion, "work completion must not create bills");
  }
);
