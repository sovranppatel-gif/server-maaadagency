import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import cookieParser from "cookie-parser";
import mongoose from "mongoose";

import routes from "../src/routes/index.js";
import { errorHandler, notFound } from "../src/middleware/error.js";
import { sanitizeRequest } from "../src/middleware/sanitize.js";
import { signAccessToken } from "../src/utils/jwt.js";
import { User } from "../src/models/User.js";
import { Employee } from "../src/models/Employee.js";
import { Lead } from "../src/models/Lead.js";
import { LeadFollowUp } from "../src/models/LeadFollowUp.js";
import { LeadVisit } from "../src/models/LeadVisit.js";
import { Work } from "../src/models/Work.js";
import { Client } from "../src/models/Client.js";
import { Project } from "../src/models/Project.js";
import { Notification } from "../src/models/Notification.js";

const oid = () => new mongoose.Types.ObjectId();

function makeChain(result) {
  let excluded = [];
  const applySelect = (val) => {
    if (!excluded.length || !val) return val;
    const strip = (item) => {
      if (!item || typeof item !== "object") return item;
      const copy = typeof item.toObject === "function" ? item.toObject() : { ...item };
      for (const k of excluded) delete copy[k];
      return copy;
    };
    return Array.isArray(val) ? val.map(strip) : strip(val);
  };
  const chain = {
    select(spec) {
      if (typeof spec === "string") {
        excluded = spec.split(/\s+/).filter((s) => s.startsWith("-")).map((s) => s.slice(1));
      }
      return chain;
    },
    populate() { return chain; },
    sort() { return chain; },
    skip() { return chain; },
    limit() { return chain; },
    session() { return chain; },
    lean() { return Promise.resolve(applySelect(result)); },
    then(resolve, reject) { return Promise.resolve(applySelect(result)).then(resolve, reject); },
  };
  return chain;
}

function makeDoc(data) {
  const doc = {
    activities: [],
    activity: [],
    qualityHistory: [],
    historicalFollowUps: [],
    reassignmentHistory: [],
    revisionHistory: [],
    attachments: [],
    ...data,
    log(label, actor, description) {
      doc.activity.push({ label, actor, description, timestamp: new Date() });
    },
    async save() {
      doc.updatedAt = new Date();
      return doc;
    },
    toObject() {
      const clone = { ...doc };
      delete clone.log;
      delete clone.save;
      delete clone.toObject;
      delete clone.toJSON;
      return clone;
    },
    toJSON() {
      return { ...JSON.parse(JSON.stringify(doc.toObject())), id: String(doc._id) };
    },
  };
  return doc;
}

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
  return { status: res.status, json: await res.json().catch(() => null) };
}

test("Employee Lead Detail 15-point Security & Access Regression Suite", async (t) => {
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

  const readyStateDesc = Object.getOwnPropertyDescriptor(mongoose.connection, "readyState");
  Object.defineProperty(mongoose.connection, "readyState", { configurable: true, get: () => 1 });
  const prevBuffer = mongoose.get("bufferCommands");
  mongoose.set("bufferCommands", false);

  const originals = [];
  const stub = (obj, key, fn) => {
    originals.push([obj, key, Object.getOwnPropertyDescriptor(obj, key)]);
    Object.defineProperty(obj, key, { value: fn, configurable: true, writable: true });
  };

  t.after(async () => {
    for (const [obj, key, desc] of originals.reverse()) {
      if (desc) Object.defineProperty(obj, key, desc);
      else delete obj[key];
    }
    if (readyStateDesc) Object.defineProperty(mongoose.connection, "readyState", readyStateDesc);
    else delete mongoose.connection.readyState;
    mongoose.set("bufferCommands", prevBuffer);
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  const adminUserId = oid();
  const salesEmpId = oid();
  const salesUserId = oid();
  const otherEmpId = oid();
  const otherUserId = oid();
  const execEmpId = oid();
  const execUserId = oid();
  const inactiveEmpId = oid();
  const inactiveUserId = oid();

  const employees = {
    [String(salesEmpId)]: { _id: salesEmpId, name: "Sales Emp", role: "Sales", isActive: true },
    [String(otherEmpId)]: { _id: otherEmpId, name: "Other Emp", role: "Sales", isActive: true },
    [String(execEmpId)]: { _id: execEmpId, name: "Exec Emp", role: "Production", isActive: true },
    [String(inactiveEmpId)]: { _id: inactiveEmpId, name: "Inactive Emp", role: "Sales", isActive: false },
  };
  const users = {
    [String(adminUserId)]: { _id: adminUserId, name: "Master Admin", email: "adm@t.local", role: "MASTER_ADMIN", isActive: true, tokenVersion: 0 },
    [String(salesUserId)]: { _id: salesUserId, name: "Sales Emp", email: "sales@t.local", role: "EMPLOYEE", isActive: true, tokenVersion: 0, employee: employees[String(salesEmpId)] },
    [String(otherUserId)]: { _id: otherUserId, name: "Other Emp", email: "other@t.local", role: "EMPLOYEE", isActive: true, tokenVersion: 0, employee: employees[String(otherEmpId)] },
    [String(execUserId)]: { _id: execUserId, name: "Exec Emp", email: "exec@t.local", role: "EMPLOYEE", isActive: true, tokenVersion: 0, employee: employees[String(execEmpId)] },
    [String(inactiveUserId)]: { _id: inactiveUserId, name: "Inactive Emp", email: "inact@t.local", role: "EMPLOYEE", isActive: true, tokenVersion: 0, employee: employees[String(inactiveEmpId)] },
  };

  const leadId = oid();
  const lead = makeDoc({
    _id: leadId,
    code: "LD-1048",
    clientId: oid(),
    clientName: "Synthetic Client",
    phone: "919800001048",
    service: "Branding",
    requirement: "Retail signage suite",
    description: "Storefront + indoor branding",
    source: "EMPLOYEE_MANUAL",
    creationSource: "EMPLOYEE_MANUAL",
    createdBy: salesUserId,
    createdByEmployeeId: salesEmpId,
    createdByName: "Sales Emp",
    createdByRole: "EMPLOYEE",
    assignedEmployeeId: salesEmpId,
    status: "Assigned",
    priority: "HIGH",
    budget: "Rs 85,000",
    internalRemarks: "Margin 28%",
    followUpLimit: 4,
    activity: [{ label: "Lead Created", actor: "Admin", timestamp: new Date() }],
    attachments: [{ name: "internal.pdf", url: "/uploads/internal.pdf" }],
    importMetadata: { sourceSheet: "Sheet1" },
    historicalFollowUps: [{ rawResponse: "OLD CALL", note: "Excel note" }],
  });

  const followUps = [];
  const salesWork = makeDoc({
    _id: oid(),
    code: "WK-101",
    leadId,
    salesEmployeeId: salesEmpId,
    employeeId: execEmpId,
    clientId: lead.clientId,
    clientName: "Synthetic Client",
    title: "Production Work Order",
    service: "Branding",
    priority: "HIGH",
    status: "IN_PROGRESS",
    progress: 40,
    acceptedAmountPaise: 5500000,
    deadline: new Date(Date.now() + 7 * 86400_000),
  });
  const works = [salesWork];

  stub(User, "findById", (id) => makeChain(users[String(id)] ?? null));
  stub(User, "findOne", () => makeChain(null));
  stub(Employee, "findById", (id) => makeChain(employees[String(id)] ?? null));
  stub(Client, "findById", () => makeChain(null));
  stub(Project, "findById", () => makeChain(null));
  stub(Notification, "create", async (doc) => makeDoc({ _id: oid(), ...doc }));
  stub(Notification, "findOne", () => makeChain(null));
  stub(Lead, "exists", async (filter) => (String(filter._id) === String(leadId) && String(filter.assignedEmployeeId) === String(lead.assignedEmployeeId) ? { _id: leadId } : null));
  stub(Lead, "findOne", (filter = {}) => {
    const hit = (filter._id && String(filter._id) === String(leadId)) || (filter.code && filter.code === "LD-1048") ? lead : null;
    return makeChain(hit);
  });
  stub(LeadFollowUp, "findOne", (filter = {}) => {
    const hit = followUps.find((f) => String(f.leadId) === String(filter.leadId) && f.idempotencyKey === filter.idempotencyKey) ?? null;
    return makeChain(hit);
  });
  stub(LeadFollowUp, "countDocuments", async () => followUps.length);
  stub(LeadFollowUp, "create", async (doc) => {
    const saved = makeDoc({ _id: oid(), ...doc });
    followUps.push(saved);
    return saved;
  });
  stub(LeadVisit, "updateMany", () => makeChain({ modifiedCount: 0 }));
  stub(Work, "find", (filter = {}) => {
    const rows = works.filter((w) => {
      if (filter.leadId && String(w.leadId) !== String(filter.leadId)) return false;
      if (filter.employeeId && String(w.employeeId) !== String(filter.employeeId)) return false;
      return true;
    });
    return makeChain(rows);
  });
  stub(Work, "countDocuments", async (filter = {}) => {
    return works.filter((w) => {
      if (filter.leadId && String(w.leadId) !== String(filter.leadId)) return false;
      if (filter.employeeId && String(w.employeeId) !== String(filter.employeeId)) return false;
      return true;
    }).length;
  });
  stub(Work, "findOne", (filter = {}) => {
    const hit = works.find((w) => (filter._id && String(w._id) === String(filter._id)) || (filter.code && w.code === filter.code)) ?? null;
    return makeChain(hit);
  });

  const adminToken = signAccessToken(users[String(adminUserId)]);
  const salesToken = signAccessToken(users[String(salesUserId)]);
  const otherToken = signAccessToken(users[String(otherUserId)]);
  const execToken = signAccessToken(users[String(execUserId)]);
  const inactiveToken = signAccessToken(users[String(inactiveUserId)]);

  // 1 & 15. Assigned Employee sees Lead without unauthorized internal/admin fields
  const getOwn = await req(baseUrl, "GET", "/api/leads/LD-1048", { token: salesToken });
  assert.equal(getOwn.status, 200);
  assert.equal(getOwn.json.data.code, "LD-1048");
  assert.equal(getOwn.json.data.budget, undefined);
  assert.equal(getOwn.json.data.internalRemarks, undefined);
  assert.equal(getOwn.json.data.activity, undefined);
  assert.equal(getOwn.json.data.attachments, undefined);
  assert.equal(getOwn.json.data.importMetadata, undefined);

  // 2 & 3. Other Employee receives 404; Inactive Employee denied (401)
  assert.equal((await req(baseUrl, "GET", "/api/leads/LD-1048", { token: otherToken })).status, 404);
  assert.equal((await req(baseUrl, "GET", "/api/leads/LD-1048", { token: inactiveToken })).status, 401);

  // 4, 5, 6, 7, 10. Employee edits allowed fields; rejected for assignedEmployeeId, creationSource, budget, historicalFollowUps
  const safePatch = await req(baseUrl, "PATCH", `/api/leads/${leadId}`, {
    token: salesToken,
    body: { notes: "Updated field note", locationAddress: "New Site Address" },
  });
  assert.equal(safePatch.status, 200);
  assert.equal(safePatch.json.data.notes, "Updated field note");

  for (const blockedBody of [
    { assignedEmployeeId: String(otherEmpId) },
    { creationSource: "ADMIN_MANUAL" },
    { budget: "1000" },
    { internalRemarks: "Attempt" },
    { historicalFollowUps: [] },
  ]) {
    const blockedRes = await req(baseUrl, "PATCH", `/api/leads/${leadId}`, { token: salesToken, body: blockedBody });
    assert.equal(blockedRes.status, 422);
  }

  // 8. Employee status transitions follow backend rules & lock once Admin finalized
  assert.equal((await req(baseUrl, "PATCH", `/api/leads/${leadId}/status`, { token: salesToken, body: { status: "In Progress" } })).status, 200);
  assert.equal((await req(baseUrl, "PATCH", `/api/leads/${leadId}/status`, { token: salesToken, body: { status: "Approved" } })).status, 403);

  lead.status = "Approved";
  assert.equal((await req(baseUrl, "PATCH", `/api/leads/${leadId}/status`, { token: salesToken, body: { status: "In Progress" } })).status, 409);
  lead.status = "In Progress";

  // 9. Employee cannot bypass 4 follow-up limit
  for (let i = 1; i <= 4; i += 1) {
    const fuRes = await req(baseUrl, "POST", `/api/leads/${leadId}/follow-ups`, {
      token: salesToken,
      headers: { "Idempotency-Key": `idem-fu-limit-attempt-000${i}` },
      body: {
        communicationType: "Call",
        callResponse: "CALL_BACK",
        contactedAt: new Date(Date.now() - 60_000).toISOString(),
        discussionNotes: `Attempt ${i}`,
        interestLevel: "Neutral",
        quotationRequired: false,
      },
    });
    assert.equal(fuRes.status, 201);
  }
  const overLimit = await req(baseUrl, "POST", `/api/leads/${leadId}/follow-ups`, {
    token: salesToken,
    headers: { "Idempotency-Key": "idem-fu-limit-attempt-0005" },
    body: {
      communicationType: "Call",
      callResponse: "CALL_BACK",
      contactedAt: new Date(Date.now() - 60_000).toISOString(),
      discussionNotes: "Attempt 5",
      interestLevel: "Neutral",
      quotationRequired: false,
    },
  });
  assert.equal(overLimit.status, 409);

  // 11, 12, 13. Work Order isolation: Sales Owner sees summary (no acceptedAmountPaise) & cannot open task; Execution Assignee can open task
  const salesWorks = await req(baseUrl, "GET", `/api/works?leadId=${leadId}`, { token: salesToken });
  assert.equal(salesWorks.status, 200);
  assert.equal(salesWorks.json.data.length, 1);
  assert.equal(salesWorks.json.data[0].acceptedAmountPaise, undefined);

  assert.equal((await req(baseUrl, "GET", `/api/works/${salesWork._id}`, { token: salesToken })).status, 404);
  assert.equal((await req(baseUrl, "GET", `/api/works/${salesWork._id}`, { token: execToken })).status, 200);

  // 14. Reassignment revokes previous Employee access immediately
  const reassign = await req(baseUrl, "POST", `/api/leads/${leadId}/assign`, {
    token: adminToken,
    body: { employeeId: String(otherEmpId), reason: "Reassigned for coverage" },
  });
  assert.equal(reassign.status, 200);
  assert.equal((await req(baseUrl, "GET", "/api/leads/LD-1048", { token: salesToken })).status, 404);
  assert.equal((await req(baseUrl, "GET", "/api/leads/LD-1048", { token: otherToken })).status, 200);
});
