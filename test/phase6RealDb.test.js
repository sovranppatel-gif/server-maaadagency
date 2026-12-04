import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import bcrypt from "bcryptjs";
import express from "express";
import cookieParser from "cookie-parser";
import mongoose from "mongoose";

import routes from "../src/routes/index.js";
import { errorHandler, notFound } from "../src/middleware/error.js";
import { sanitizeRequest } from "../src/middleware/sanitize.js";
import { signAccessToken } from "../src/utils/jwt.js";
import { User } from "../src/models/User.js";
import { Employee } from "../src/models/Employee.js";
import { Service } from "../src/models/Service.js";
import { Client } from "../src/models/Client.js";
import { Lead } from "../src/models/Lead.js";
import { Quotation } from "../src/models/Quotation.js";
import { Work } from "../src/models/Work.js";
import { PaymentRecord } from "../src/models/PaymentRecord.js";
import { Notification } from "../src/models/Notification.js";
import { LeadFollowUp } from "../src/models/LeadFollowUp.js";
import { LeadVisit } from "../src/models/LeadVisit.js";

const isolatedUri = process.env.PHASE6_ISOLATED_MONGO_URI || "";
const isSafeTestUri = /^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/phase6_test/i.test(isolatedUri);

async function req(baseUrl, method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

test(
  "Phase 6 Real MongoDB End-to-End Lead-to-Work Conversion Lifecycle",
  {
    skip: !isSafeTestUri
      ? "Set PHASE6_ISOLATED_MONGO_URI=mongodb://127.0.0.1:27099/phase6_test to run isolated real MongoDB E2E tests"
      : false,
  },
  async (t) => {
    await mongoose.connect(isolatedUri);
    assert.ok(
      mongoose.connection.db.databaseName.toLowerCase().startsWith("phase6_test"),
      "Refusing to run against non-test database"
    );
    await mongoose.connection.db.dropDatabase();
    await Promise.all([
      User.syncIndexes(),
      Employee.syncIndexes(),
      Service.syncIndexes(),
      Client.syncIndexes(),
      Lead.syncIndexes(),
      Quotation.syncIndexes(),
      Work.syncIndexes(),
      PaymentRecord.syncIndexes(),
      Notification.syncIndexes(),
    ]);

    const app = express();
    app.use(cookieParser());
    app.use(express.json({ limit: "1mb" }));
    app.use(sanitizeRequest);
    app.use("/api", routes);
    app.use(notFound);
    app.use(errorHandler);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    t.after(async () => {
      await mongoose.connection.db.dropDatabase();
      await mongoose.disconnect();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    });

    const passwordHash = await bcrypt.hash("TestPass@123", 10);
    const adminUser = await User.create({
      name: "Master Admin E2E",
      email: "admin-e2e@test.local",
      passwordHash,
      role: "MASTER_ADMIN",
      isActive: true,
    });

    const salesUser = await User.create({
      name: "Sales Owner",
      email: "sales-e2e@test.local",
      passwordHash,
      role: "EMPLOYEE",
      isActive: true,
    });
    const salesEmp = await Employee.create({
      name: "Sales Owner",
      email: "sales-e2e@test.local",
      phone: "9800000001",
      role: "Sales Executive",
      department: "Sales",
      user: salesUser._id,
      isActive: true,
    });
    salesUser.employee = salesEmp._id;
    await salesUser.save();

    const execUser = await User.create({
      name: "Exec Engineer",
      email: "exec-e2e@test.local",
      passwordHash,
      role: "EMPLOYEE",
      isActive: true,
    });
    const execEmp = await Employee.create({
      name: "Exec Engineer",
      email: "exec-e2e@test.local",
      phone: "9800000002",
      role: "Production Specialist",
      department: "Production",
      user: execUser._id,
      isActive: true,
    });
    execUser.employee = execEmp._id;
    await execUser.save();

    const otherUser = await User.create({
      name: "Other Employee",
      email: "other-e2e@test.local",
      passwordHash,
      role: "EMPLOYEE",
      isActive: true,
    });
    const otherEmp = await Employee.create({
      name: "Other Employee",
      email: "other-e2e@test.local",
      phone: "9800000003",
      role: "Designer",
      department: "Graphic Design",
      user: otherUser._id,
      isActive: true,
    });
    otherUser.employee = otherEmp._id;
    await otherUser.save();

    await Service.create({
      name: "Hoarding",
      description: "Highway billboard advertising",
      status: "Active",
    });

    const client = await Client.create({
      name: "Metro Retail",
      company: "Metro Retail Pvt Ltd",
      phone: "9810011223",
      email: "billing@metroretail.example",
      address: "MG Road, Suite 12",
      city: "Jaipur",
      state: "Rajasthan",
    });

    const adminToken = signAccessToken(adminUser);
    const salesToken = signAccessToken(salesUser);
    const execToken = signAccessToken(execUser);
    const otherToken = signAccessToken(otherUser);

    // 1. Employee manually creates a Lead -> JWT creator identity forced, auto-assigned Sales Owner, Admin notified
    const leadCreate = await req(baseUrl, "POST", "/api/leads", {
      token: salesToken,
      headers: { "Idempotency-Key": "idem-e2e-lead-create-0001" },
      body: {
        clientName: "Metro Retail",
        phone: "9810011223",
        company: "Metro Retail Pvt Ltd",
        service: "Hoarding",
        requirement: "20x10 frontlit hoarding near Toll Plaza",
        source: "EMPLOYEE_MANUAL",
        creationSource: "ADMIN_MANUAL",
        assignedEmployeeId: String(otherEmp._id),
        locationAddress: "Toll Plaza Km 14",
        preferredContactTime: "Morning 10-12",
        notes: "Needs structural clearance",
      },
    });
    assert.equal(leadCreate.status, 201);
    const leadId = String(leadCreate.json.data.id ?? leadCreate.json.data._id);
    const leadCode = leadCreate.json.data.code;
    assert.equal(leadCreate.json.data.creationSource, "EMPLOYEE_MANUAL");
    assert.equal(String(leadCreate.json.data.createdByEmployeeId), String(salesEmp._id));
    assert.equal(String(leadCreate.json.data.assignedEmployeeId), String(salesEmp._id));

    const adminNotifications = await Notification.find({ userId: null }).lean();
    assert.ok(adminNotifications.some((n) => String(n.href).includes(leadCode)), "Admin should receive new employee lead notification");

    // 2. Duplicate phone warning check
    const dupPhoneLead = await req(baseUrl, "POST", "/api/leads", {
      token: salesToken,
      headers: { "Idempotency-Key": "idem-e2e-lead-create-0002" },
      body: {
        clientName: "Metro Retail Branch 2",
        phone: "9810011223",
        service: "Hoarding",
        requirement: "Second site hoarding",
      },
    });
    assert.equal(dupPhoneLead.status, 201);
    assert.ok(Array.isArray(dupPhoneLead.json.meta?.warnings) && dupPhoneLead.json.meta.warnings.length > 0);

    // 3. Admin filter by creationSource & createdByEmployeeId
    const adminFiltered = await req(
      baseUrl,
      "GET",
      `/api/leads?creationSource=EMPLOYEE_MANUAL&createdByEmployeeId=${salesEmp._id}`,
      { token: adminToken }
    );
    assert.equal(adminFiltered.status, 200);
    assert.equal(adminFiltered.json.data.length, 2);

    // 4. Other Employee cannot view Lead; Sales Employee cannot patch Admin-only fields
    assert.equal((await req(baseUrl, "GET", `/api/leads/${leadId}`, { token: otherToken })).status, 404);
    assert.equal((await req(baseUrl, "PATCH", `/api/leads/${leadId}`, { token: salesToken, body: { budget: 90000 } })).status, 422);

    // 5. Follow-up & Visit recorded cleanly
    const followUp = await req(baseUrl, "POST", `/api/leads/${leadId}/follow-ups`, {
      token: salesToken,
      headers: { "Idempotency-Key": "idem-e2e-followup-0001" },
      body: {
        communicationType: "Call",
        callResponse: "INTERESTED",
        contactedAt: new Date().toISOString(),
        discussionNotes: "Initial pitch completed with marketing manager",
        interestLevel: "Interested",
        quotationRequired: true,
        nextFollowUpAt: new Date(Date.now() + 86400_000).toISOString(),
      },
    });
    assert.equal(followUp.status, 201);
    const visit = await req(baseUrl, "POST", `/api/leads/${leadId}/visits`, {
      token: salesToken,
      headers: { "Idempotency-Key": "idem-e2e-visit-000001" },
      body: {
        visitType: "SITE_VISIT",
        title: "Highway Toll Plaza Inspection",
        scheduledStart: new Date(Date.now() + 2 * 86400_000).toISOString(),
        locationType: "PROJECT_SITE",
        locationAddress: "Toll Plaza Km 14",
        notes: "Inspect structure mount points",
      },
    });
    assert.equal(visit.status, 201);

    // 6. Sales Employee drafts Quotation & submits for approval
    const quoteDraft = await req(baseUrl, "POST", "/api/quotations", {
      token: salesToken,
      headers: { "Idempotency-Key": "e2e-quote-create-1" },
      body: {
        leadId,
        validFrom: new Date().toISOString(),
        validUntil: new Date(Date.now() + 15 * 86400_000).toISOString(),
        lineItems: [
          {
            serviceName: "Hoarding",
            description: "20x10 frontlit fabrication and mounting",
            quantityMilli: 1000,
            unit: "Unit",
            unitRatePaise: 7500000,
            discountBps: 0,
            taxRateBps: 1800,
          },
        ],
      },
    });
    assert.equal(quoteDraft.status, 201);
    const quoteId = String(quoteDraft.json.data.id ?? quoteDraft.json.data._id);

    const quoteSubmit = await req(baseUrl, "POST", `/api/quotations/${quoteId}/submit`, {
      token: salesToken,
      headers: { "Idempotency-Key": "idem-e2e-quote-sub-0001" },
    });
    assert.equal(quoteSubmit.status, 200);
    assert.equal(quoteSubmit.json.data.status, "PENDING_APPROVAL");

    // Employee blocked from approval, customer acceptance, and work conversion
    assert.equal((await req(baseUrl, "POST", `/api/quotations/${quoteId}/approve`, { token: salesToken, headers: { "Idempotency-Key": "idem-e2e-emp-app-0001" } })).status, 403);

    // 7. Admin approves v1 -> conversion blocked until customer acceptance
    const admApp1 = await req(baseUrl, "POST", `/api/quotations/${quoteId}/approve`, {
      token: adminToken,
      headers: { "Idempotency-Key": "idem-e2e-adm-app-0001" },
    });
    assert.equal(admApp1.status, 200);
    assert.equal(
      (
        await req(baseUrl, "POST", `/api/quotations/${quoteId}/convert-to-work`, {
          token: adminToken,
          headers: { "Idempotency-Key": "idem-e2e-early-conv-0001" },
          body: { title: "Too Early", priority: "MEDIUM", employeeId: String(execEmp._id), deadline: new Date(Date.now() + 7 * 86400_000).toISOString() },
        })
      ).status,
      409
    );

    // 8. Admin sends v1 -> records CHANGES_REQUESTED -> Revision v2 -> Approve -> Sent -> Customer ACCEPTED
    await req(baseUrl, "POST", `/api/quotations/${quoteId}/sent`, {
      token: adminToken,
      headers: { "Idempotency-Key": "idem-e2e-sent-000001" },
      body: { sentMethod: "EMAIL" },
    });

    const custChange = await req(baseUrl, "POST", `/api/quotations/${quoteId}/customer-decision`, {
      token: adminToken,
      headers: { "Idempotency-Key": "idem-e2e-cust-chg-0001" },
      body: { decision: "CHANGES_REQUESTED", evidenceType: "WHATSAPP", evidenceReference: "Msg #22", note: "Include lighting fixture" },
    });
    assert.equal(custChange.status, 200);
    assert.equal(custChange.json.data.customerDecisionStatus, "CHANGES_REQUESTED");
    assert.equal(custChange.json.data.status, "REVISION_REQUESTED");

    const rev2 = await req(baseUrl, "POST", `/api/quotations/${quoteId}/revise`, {
      token: salesToken,
      headers: { "Idempotency-Key": "idem-e2e-rev-0002" },
    });
    assert.equal(rev2.status, 200);
    assert.equal(rev2.json.data.version, 2);
    assert.equal(rev2.json.data.customerDecisionStatus, "NOT_SENT");

    await req(baseUrl, "POST", `/api/quotations/${quoteId}/submit`, { token: salesToken, headers: { "Idempotency-Key": "idem-e2e-sub-0002" } });
    await req(baseUrl, "POST", `/api/quotations/${quoteId}/approve`, { token: adminToken, headers: { "Idempotency-Key": "idem-e2e-app-0002" } });
    await req(baseUrl, "POST", `/api/quotations/${quoteId}/sent`, { token: adminToken, headers: { "Idempotency-Key": "idem-e2e-sent-0002" }, body: { sentMethod: "EMAIL" } });

    const custAccept = await req(baseUrl, "POST", `/api/quotations/${quoteId}/customer-decision`, {
      token: adminToken,
      headers: { "Idempotency-Key": "idem-e2e-cust-acc-0002" },
      body: { decision: "ACCEPTED", evidenceType: "SIGNED_DOCUMENT", evidenceReference: "PO-2026-991", note: "Signed PO received" },
    });
    assert.equal(custAccept.status, 200);
    assert.equal(custAccept.json.data.status, "ACCEPTED");
    assert.equal(custAccept.json.data.customerDecisionStatus, "ACCEPTED");
    assert.equal(custAccept.json.data.customerDecisionHistory.length, 2);

    // 9. Admin converts v2 -> Work Order assigned to execEmp
    const deadlineIso = new Date(Date.now() + 12 * 86400_000).toISOString();
    const conv = await req(baseUrl, "POST", `/api/quotations/${quoteId}/convert-to-work`, {
      token: adminToken,
      headers: { "Idempotency-Key": "idem-e2e-conv-v2-0001" },
      body: {
        title: "Metro Retail Toll Plaza Hoarding",
        service: "Hoarding",
        priority: "HIGH",
        deadline: deadlineIso,
        employeeId: String(execEmp._id),
        teamDepartment: "Production",
        scope: "20x10 frontlit + lighting",
        deliverables: "Fabricated frame, vinyl print, installation photos",
      },
    });
    assert.equal(conv.status, 201);
    const workId = String(conv.json.data.work.id ?? conv.json.data.work._id);
    assert.equal(String(conv.json.data.work.employeeId), String(execEmp._id));
    assert.equal(String(conv.json.data.work.salesEmployeeId), String(salesEmp._id));
    assert.equal(conv.json.data.work.quotationVersion, 2);

    // Lead Sales Owner preserved; Execution Employee notified
    const dbLead = await Lead.findById(leadId).lean();
    assert.equal(String(dbLead.assignedEmployeeId), String(salesEmp._id));
    const execNotifs = await Notification.find({ userId: execUser._id }).lean();
    assert.ok(execNotifs.some((n) => String(n.href).includes("/employee/tasks")), "Execution employee should be notified");

    // Duplicate conversion blocked by 409; idempotency replay returns 200
    assert.equal(
      (
        await req(baseUrl, "POST", `/api/quotations/${quoteId}/convert-to-work`, {
          token: adminToken,
          headers: { "Idempotency-Key": "idem-e2e-conv-dup-0001" },
          body: { title: "Dup", priority: "LOW", employeeId: String(execEmp._id), deadline: deadlineIso },
        })
      ).status,
      409
    );
    assert.equal(await Work.countDocuments({ quotationId: quoteId }), 1);
    const conversionReplay = await req(baseUrl, "POST", `/api/quotations/${quoteId}/convert-to-work`, {
      token: adminToken,
      headers: { "Idempotency-Key": "idem-e2e-conv-v2-0001" },
      body: {
        title: "Metro Retail Toll Plaza Hoarding",
        service: "Hoarding",
        priority: "HIGH",
        deadline: deadlineIso,
        employeeId: String(execEmp._id),
        teamDepartment: "Production",
        scope: "20x10 frontlit + lighting",
        deliverables: "Fabricated frame, vinyl print, installation photos",
      },
    });
    assert.equal(conversionReplay.status, 200);
    assert.equal(await PaymentRecord.countDocuments({ workId }), 1);
    assert.equal((await PaymentRecord.findOne({ workId }).select("dueDate").lean()).dueDate, undefined);

    // Execution Employee still cannot access Sales Lead, and Sales Owner can inspect linked work summary without financial secrets
    assert.equal((await req(baseUrl, "GET", `/api/leads/${leadId}`, { token: execToken })).status, 404);
    const salesLinkedWorks = await req(baseUrl, "GET", `/api/works?leadId=${leadId}`, { token: salesToken });
    assert.equal(salesLinkedWorks.status, 200);
    assert.equal(salesLinkedWorks.json.data.length, 1);
    assert.equal(salesLinkedWorks.json.data[0].acceptedAmountPaise, undefined);

    // 10. Execution Employee progresses, submits, and Admin completes Work Order
    assert.equal(
      (await req(baseUrl, "PATCH", `/api/works/${workId}/progress`, { token: execToken, body: { progress: 65, progressNote: "Frame erected" } })).status,
      200
    );
    assert.equal(
      (await req(baseUrl, "POST", `/api/works/${workId}/submit`, { token: execToken, body: { summary: "Installation completed with lighting" } })).status,
      200
    );
    const revWork = await req(baseUrl, "POST", `/api/works/${workId}/approve`, {
      token: adminToken,
    });
    assert.equal(revWork.status, 200);
    assert.equal(revWork.json.data.status, "APPROVED");
    const completeWork = await req(baseUrl, "POST", `/api/works/${workId}/complete`, {
      token: adminToken,
    });
    assert.equal(completeWork.status, 200);
    assert.equal(completeWork.json.data.status, "COMPLETED");

    // 11. Real MongoDB Dashboard KPIs reflect the complete lifecycle
    const adminDash = await req(baseUrl, "GET", "/api/analytics/dashboard", { token: adminToken });
    assert.equal(adminDash.status, 200);
    assert.ok(adminDash.json.data.employeeCreatedLeads >= 2);
    assert.ok(adminDash.json.data.acceptedQuotations >= 1);
    assert.ok(adminDash.json.data.convertedWorkOrders >= 1);
    assert.ok(adminDash.json.data.completedWorkOrders >= 1);

    const salesDash = await req(baseUrl, "GET", "/api/analytics/employee-dashboard", { token: salesToken });
    assert.equal(salesDash.status, 200);
    assert.ok(salesDash.json.data.myLeads >= 2);
    assert.ok(salesDash.json.data.leadsCreatedByMe >= 2);
    assert.ok(salesDash.json.data.myFollowUps >= 1);
    assert.ok(salesDash.json.data.myVisits >= 1);
    assert.ok(salesDash.json.data.myQuotations >= 1);

    const execDash = await req(baseUrl, "GET", "/api/analytics/employee-dashboard", { token: execToken });
    assert.equal(execDash.status, 200);
    assert.ok(execDash.json.data.myAssignedWorkOrders >= 1);
    assert.ok(execDash.json.data.completedWorkOrders >= 1);

    // 12. An accepted sent v1 remains actionable while v2 is still a draft.
    const versionedLead = await req(baseUrl, "POST", "/api/leads", {
      token: salesToken,
      headers: { "Idempotency-Key": "idem-v1-lead-0001" },
      body: {
        clientName: "Metro Retail",
        phone: "9810011224",
        company: "Metro Retail Pvt Ltd",
        service: "Hoarding",
        requirement: "Versioned quotation acceptance test",
      },
    });
    assert.equal(versionedLead.status, 201);
    const versionedLeadId = String(versionedLead.json.data.id ?? versionedLead.json.data._id);
    const versionedQuoteDraft = await req(baseUrl, "POST", "/api/quotations", {
      token: salesToken,
      headers: { "Idempotency-Key": "idem-v1-quote-create-0001" },
      body: {
        leadId: versionedLeadId,
        validFrom: new Date().toISOString(),
        validUntil: new Date(Date.now() + 15 * 86400_000).toISOString(),
        advancePaymentType: "PERCENTAGE",
        advancePaymentValue: 2500,
        advancePaymentValueUnit: "BASIS_POINTS",
        lineItems: [{
          serviceName: "Hoarding",
          description: "Synthetic versioned workflow test",
          quantityMilli: 1000,
          unit: "Unit",
          unitRatePaise: 3000000,
          discountBps: 0,
          taxRateBps: 1800,
        }],
      },
    });
    assert.equal(versionedQuoteDraft.status, 201);
    const versionedQuoteId = String(versionedQuoteDraft.json.data.id ?? versionedQuoteDraft.json.data._id);

    assert.equal((await req(baseUrl, "POST", `/api/quotations/${versionedQuoteId}/submit`, {
      token: salesToken,
      headers: { "Idempotency-Key": "idem-v1-submit-0001" },
    })).status, 200);
    assert.equal((await req(baseUrl, "POST", `/api/quotations/${versionedQuoteId}/approve`, {
      token: adminToken,
      headers: { "Idempotency-Key": "idem-v1-approve-0001" },
    })).status, 200);
    assert.equal((await req(baseUrl, "POST", `/api/quotations/${versionedQuoteId}/sent`, {
      token: adminToken,
      headers: { "Idempotency-Key": "idem-v1-sent-0001" },
      body: { sentMethod: "EMAIL" },
    })).status, 200);
    const versionTwoDraft = await req(baseUrl, "POST", `/api/quotations/${versionedQuoteId}/revise`, {
      token: salesToken,
      headers: { "Idempotency-Key": "idem-v1-revise-0002" },
    });
    assert.equal(versionTwoDraft.status, 200);
    assert.equal(versionTwoDraft.json.data.version, 2);
    assert.equal(versionTwoDraft.json.data.status, "DRAFT");
    const historicalPdf = await fetch(`${baseUrl}/api/quotations/${versionedQuoteId}/pdf?version=1`, {
      headers: { Authorization: `Bearer ${salesToken}` },
    });
    assert.equal(historicalPdf.status, 200);
    assert.match(historicalPdf.headers.get("content-type") ?? "", /application\/pdf/);
    assert.equal((await historicalPdf.arrayBuffer()).byteLength > 1000, true);

    const wrongVersionResponse = await req(baseUrl, "POST", `/api/quotations/${versionedQuoteId}/customer-decision`, {
      token: salesToken,
      headers: { "Idempotency-Key": "idem-v1-wrong-version-0001" },
      body: { decision: "ACCEPTED", version: 2, evidenceType: "PHONE_CALL" },
    });
    assert.equal(wrongVersionResponse.status, 409);

    const versionOneAcceptance = await req(baseUrl, "POST", `/api/quotations/${versionedQuoteId}/customer-decision`, {
      token: salesToken,
      headers: { "Idempotency-Key": "idem-v1-accept-0001" },
      body: {
        decision: "ACCEPTED",
        version: 1,
        evidenceType: "PHONE_CALL",
        evidenceReference: "Synthetic acceptance evidence",
      },
    });
    assert.equal(versionOneAcceptance.status, 200);
    assert.equal(versionOneAcceptance.json.data.status, "DRAFT");
    assert.equal(versionOneAcceptance.json.data.versions.find((item) => item.version === 1).status, "ACCEPTED");
    assert.equal(versionOneAcceptance.json.data.versions.find((item) => item.version === 1).customerDecisionVerificationStatus, "PENDING_VERIFICATION");
    assert.equal((await req(baseUrl, "POST", `/api/quotations/${versionedQuoteId}/verify-customer-decision`, {
      token: salesToken,
      headers: { "Idempotency-Key": "idem-v1-employee-verify-0001" },
      body: { version: 1 },
    })).status, 403);

    const verifiedVersionOne = await req(baseUrl, "POST", `/api/quotations/${versionedQuoteId}/verify-customer-decision`, {
      token: adminToken,
      headers: { "Idempotency-Key": "idem-v1-admin-verify-0001" },
      body: { version: 1, note: "Synthetic v1 acceptance verified" },
    });
    assert.equal(verifiedVersionOne.status, 200);
    assert.equal(verifiedVersionOne.json.data.versions.find((item) => item.version === 1).customerDecisionVerificationStatus, "VERIFIED");
    assert.equal((await req(baseUrl, "POST", `/api/quotations/${versionedQuoteId}/submit`, {
      token: salesToken,
      headers: { "Idempotency-Key": "idem-v2-submit-0001" },
    })).status, 200);
    assert.equal((await req(baseUrl, "POST", `/api/quotations/${versionedQuoteId}/approve`, {
      token: adminToken,
      headers: { "Idempotency-Key": "idem-v2-approve-0001" },
    })).status, 200);
    assert.equal((await req(baseUrl, "POST", `/api/quotations/${versionedQuoteId}/sent`, {
      token: adminToken,
      headers: { "Idempotency-Key": "idem-v2-block-send-0001" },
      body: { sentMethod: "EMAIL" },
    })).status, 409);

    const versionOneWork = await req(baseUrl, "POST", `/api/quotations/${versionedQuoteId}/convert-to-work`, {
      token: adminToken,
      headers: { "Idempotency-Key": "idem-v1-convert-0001" },
      body: {
        version: 1,
        title: "Synthetic v1 work assignment",
        priority: "MEDIUM",
        employeeId: String(execEmp._id),
        deadline: new Date(Date.now() + 12 * 86400_000).toISOString(),
      },
    });
    assert.equal(versionOneWork.status, 201);
    assert.equal(versionOneWork.json.data.work.quotationVersion, 1);
    assert.equal(versionOneWork.json.data.work.acceptedAmountPaise, 3540000);
    assert.equal(versionOneWork.json.data.quotation.versions.find((item) => item.version === 1).convertedWorkCode, versionOneWork.json.data.work.code);
    const versionOnePayment = await PaymentRecord.findOne({ workId: versionOneWork.json.data.work.id }).lean();
    assert.equal(versionOnePayment.approvedTotalPaise, 3540000);
    assert.equal(versionOnePayment.amountDuePaise, 885000);
    assert.equal(versionOnePayment.paymentMilestone, "25% Advance Payment");
    assert.equal(await Work.countDocuments({ quotationId: versionedQuoteId }), 1);
    assert.equal((await req(baseUrl, "POST", `/api/quotations/${versionedQuoteId}/convert-to-work`, {
      token: adminToken,
      headers: { "Idempotency-Key": "idem-v1-convert-duplicate-0001" },
      body: {
        version: 1,
        title: "Duplicate synthetic assignment",
        priority: "LOW",
        employeeId: String(execEmp._id),
        deadline: new Date(Date.now() + 12 * 86400_000).toISOString(),
      },
    })).status, 409);

    const paymentId = String(versionOnePayment._id);
    const paymentWorkId = String(versionOneWork.json.data.work.id);
    const executionLedgerDenied = await req(baseUrl, "GET", `/api/payments/work/${paymentWorkId}`, {
      token: execToken,
    });
    assert.equal(executionLedgerDenied.status, 403);
    const salesLedgerBefore = await req(baseUrl, "GET", `/api/payments/work/${paymentWorkId}`, {
      token: salesToken,
    });
    assert.equal(salesLedgerBefore.status, 200);

    const employeePaymentDenied = await req(baseUrl, "POST", `/api/payments/${paymentId}/transactions`, {
      token: execToken,
      body: {
        amountPaise: 100_000,
        paymentMethod: "UPI",
        idempotencyKey: "phase6-exec-payment-0001",
      },
    });
    assert.equal(employeePaymentDenied.status, 403);

    const firstReport = await req(baseUrl, "POST", `/api/payments/${paymentId}/transactions`, {
      token: salesToken,
      body: {
        amountPaise: 100_000,
        paymentMethod: "UPI",
        idempotencyKey: "phase6-sales-payment-0001",
      },
    });
    assert.equal(firstReport.status, 201);
    const firstTransaction = firstReport.json.data.transactions.at(-1);
    const firstTransactionId = String(firstTransaction.id ?? firstTransaction._id);
    assert.equal(firstReport.json.data.amountReceivedPaise, 0);

    const concurrentReports = await Promise.all([
      req(baseUrl, "POST", `/api/payments/${paymentId}/transactions`, {
        token: salesToken,
        body: { amountPaise: 400_000, paymentMethod: "UPI", idempotencyKey: "phase6-race-payment-0001" },
      }),
      req(baseUrl, "POST", `/api/payments/${paymentId}/transactions`, {
        token: salesToken,
        body: { amountPaise: 400_000, paymentMethod: "UPI", idempotencyKey: "phase6-race-payment-0002" },
      }),
    ]);
    assert.deepEqual(concurrentReports.map((item) => item.status).sort(), [201, 409]);
    const pendingLedger = await req(baseUrl, "GET", `/api/payments/work/${paymentWorkId}`, {
      token: salesToken,
    });
    assert.equal(pendingLedger.json.data.summary.verifiedReceivedPaise, 0);
    assert.equal(pendingLedger.json.data.summary.pendingVerificationPaise, 500_000);
    const recordAfterRace = await PaymentRecord.findById(paymentId).lean();
    const racingTransaction = recordAfterRace.transactions.find((item) => item.amountPaise === 400_000);
    const rejectedTransaction = await req(
      baseUrl,
      "POST",
      `/api/payments/${paymentId}/transactions/${racingTransaction._id}/verify`,
      {
        token: adminToken,
        body: { decision: "REJECT", rejectionReason: "Synthetic rejected receipt", sendReceiptEmail: false },
      }
    );
    assert.equal(rejectedTransaction.status, 200);
    assert.equal(rejectedTransaction.json.data.amountReceivedPaise, 0);

    const verifiedTransaction = await req(baseUrl, "POST", `/api/payments/${paymentId}/transactions/${firstTransactionId}/verify`, {
      token: adminToken,
      body: { decision: "VERIFY", sendReceiptEmail: false },
    });
    assert.equal(verifiedTransaction.status, 200);
    assert.equal(verifiedTransaction.json.data.amountReceivedPaise, 100_000);
    const duplicateReport = await req(baseUrl, "POST", `/api/payments/${paymentId}/transactions`, {
      token: salesToken,
      body: {
        amountPaise: 100_000,
        paymentMethod: "UPI",
        idempotencyKey: "phase6-sales-payment-0001",
      },
    });
    assert.equal(duplicateReport.status, 200);
    assert.equal(duplicateReport.json.data.transactions.length, 2, "idempotent retries must not append a duplicate transaction");

    const reversed = await req(baseUrl, "POST", `/api/payments/${paymentId}/transactions/${firstTransactionId}/reverse`, {
      token: adminToken,
      body: {
        amountPaise: 50_000,
        reason: "Synthetic reversal regression test",
        idempotencyKey: "phase6-reversal-payment-0001",
      },
    });
    assert.equal(reversed.status, 200);
    assert.equal(reversed.json.data.amountReceivedPaise, 50_000);

    const overScheduled = await req(baseUrl, "POST", "/api/payments", {
      token: adminToken,
      body: {
        workId: paymentWorkId,
        paymentMilestone: "Over-contract synthetic milestone",
        amountDuePaise: 2_655_001,
      },
    });
    assert.equal(overScheduled.status, 409);
  }
);
