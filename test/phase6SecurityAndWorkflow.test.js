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
import { Quotation } from "../src/models/Quotation.js";
import { Work } from "../src/models/Work.js";
import { Client } from "../src/models/Client.js";
import { Service } from "../src/models/Service.js";
import { Notification } from "../src/models/Notification.js";
import { LeadFollowUp } from "../src/models/LeadFollowUp.js";
import { LeadVisit } from "../src/models/LeadVisit.js";
import { Project } from "../src/models/Project.js";
import { Conversation } from "../src/models/Conversation.js";
import { Message } from "../src/models/Message.js";
import { Counter } from "../src/models/Counter.js";
import { PaymentRecord } from "../src/models/PaymentRecord.js";
import { FinalBill } from "../src/models/FinalBill.js";

const oid = () => new mongoose.Types.ObjectId();

const ADMIN_USER_ID = oid();
const SALES_EMP_ID = oid();
const SALES_USER_ID = oid();
const EXEC_EMP_ID = oid();
const EXEC_USER_ID = oid();
const OTHER_EMP_ID = oid();
const OTHER_USER_ID = oid();
const INACTIVE_EMP_ID = oid();
const INACTIVE_USER_ID = oid();

function makeUsers() {
  const employees = {
    [String(SALES_EMP_ID)]: { _id: SALES_EMP_ID, name: "Riya Sales", role: "Sales Executive", isActive: true, avatarColor: "#E0521F" },
    [String(EXEC_EMP_ID)]: { _id: EXEC_EMP_ID, name: "Vikram Production", role: "Production Lead", isActive: true, avatarColor: "#2563EB" },
    [String(OTHER_EMP_ID)]: { _id: OTHER_EMP_ID, name: "Neha Other", role: "Designer", isActive: true, avatarColor: "#16A34A" },
    [String(INACTIVE_EMP_ID)]: { _id: INACTIVE_EMP_ID, name: "Inactive Emp", role: "Sales", isActive: false, avatarColor: "#6B7280" },
  };
  const users = {
    [String(ADMIN_USER_ID)]: { _id: ADMIN_USER_ID, name: "Master Admin", email: "admin@test.local", role: "MASTER_ADMIN", isActive: true, tokenVersion: 0, employee: null },
    [String(SALES_USER_ID)]: { _id: SALES_USER_ID, name: "Riya Sales", email: "riya@test.local", role: "EMPLOYEE", isActive: true, tokenVersion: 0, employee: employees[String(SALES_EMP_ID)] },
    [String(EXEC_USER_ID)]: { _id: EXEC_USER_ID, name: "Vikram Production", email: "vikram@test.local", role: "EMPLOYEE", isActive: true, tokenVersion: 0, employee: employees[String(EXEC_EMP_ID)] },
    [String(OTHER_USER_ID)]: { _id: OTHER_USER_ID, name: "Neha Other", email: "neha@test.local", role: "EMPLOYEE", isActive: true, tokenVersion: 0, employee: employees[String(OTHER_EMP_ID)] },
    [String(INACTIVE_USER_ID)]: { _id: INACTIVE_USER_ID, name: "Inactive Emp", email: "inactive@test.local", role: "EMPLOYEE", isActive: true, tokenVersion: 0, employee: employees[String(INACTIVE_EMP_ID)] },
  };
  return { users, employees };
}

function makeChain(result) {
  const chain = {
    select() { return chain; },
    populate() { return chain; },
    sort() { return chain; },
    skip() { return chain; },
    limit() { return chain; },
    session() { return chain; },
    setOptions() { return chain; },
    lean() { return chain; },
    then(resolve, reject) { return Promise.resolve(result).then(resolve, reject); },
  };
  return chain;
}

function makeMutableDoc(data) {
  const doc = {
    activities: [],
    ...data,
    saveCount: 0,
    log(entry) {
      doc.activities.push(entry);
    },
    markModified() {},
    set(key, val) {
      doc[key] = val;
    },
    async save() {
      doc.saveCount += 1;
      doc.updatedAt = new Date();
      return doc;
    },
    toObject() {
      const clone = { ...doc };
      delete clone.save;
      delete clone.toObject;
      delete clone.toJSON;
      delete clone.log;
      delete clone.markModified;
      delete clone.set;
      delete clone.saveCount;
      return clone;
    },
    toJSON() {
      return { ...JSON.parse(JSON.stringify(doc.toObject())), id: String(doc._id) };
    },
  };
  return doc;
}

function createTestApp() {
  const app = express();
  app.use(cookieParser());
  app.use(express.json({ limit: "1mb" }));
  app.use(sanitizeRequest);
  app.use("/api", routes);
  app.use(notFound);
  app.use(errorHandler);
  return app;
}

async function jsonReq(baseUrl, method, path, { token, body, headers = {} } = {}) {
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

test("Phase 6 Security & Workflow Regression Suite (RBAC, Creator Integrity, Acceptance, Conversion, Ownership)", async (t) => {
  const app = createTestApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const readyStateDesc = Object.getOwnPropertyDescriptor(mongoose.connection, "readyState");
  Object.defineProperty(mongoose.connection, "readyState", { configurable: true, get: () => 1 });
  const prevBufferCommands = mongoose.get("bufferCommands");
  mongoose.set("bufferCommands", false);

  const { users, employees } = makeUsers();
  const leadsStore = new Map();
  const quotationsStore = new Map();
  const worksStore = new Map();
  const clientsStore = new Map();
  const paymentRecordsStore = new Map();
  const idempotencyStore = new Map();
  const notificationsStore = [];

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
    mongoose.set("bufferCommands", prevBufferCommands);
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  // Session, Counter & Notifications stubs
  stub(mongoose, "startSession", async () => {
    const err = new Error("Transaction numbers are only allowed on a replica set member or mongos");
    err.code = 20;
    return {
      withTransaction: async (fn) => fn(),
      async endSession() {},
    };
  });
  let counterSeq = 0;
  stub(Counter, "findOneAndUpdate", () => {
    counterSeq += 1;
    return makeChain({ seq: counterSeq });
  });
  stub(Counter, "findByIdAndUpdate", () => {
    counterSeq += 1;
    return makeChain({ seq: counterSeq });
  });
  stub(Notification, "insertMany", async (docs) => {
    const wrapped = docs.map((doc) => makeMutableDoc({ _id: oid(), ...doc }));
    notificationsStore.push(...wrapped);
    return wrapped;
  });
  stub(Notification, "findOne", () => makeChain(null));
  stub(Notification, "create", async (doc) => {
    const wrapped = makeMutableDoc({ _id: oid(), ...doc });
    notificationsStore.push(wrapped);
    return wrapped;
  });
  stub(Service, "findOne", () => makeChain({ _id: oid(), name: "Hoarding", isActive: true }));
  stub(User, "find", (filter) => {
    const matched = Object.values(users).filter((u) => !filter?.role || u.role === filter.role);
    return makeChain(matched);
  });
  stub(User, "findOne", (filter) => {
    const hit = Object.values(users).find((u) => {
      if (filter?.employee && String(u.employee?._id) !== String(filter.employee)) return false;
      if (filter?.isActive !== undefined && u.isActive !== filter.isActive) return false;
      return true;
    }) ?? null;
    return makeChain(hit);
  });
  stub(User, "findById", (id) => makeChain(users[String(id)] ?? null));

  stub(Employee, "findById", (id) => makeChain(employees[String(id)] ?? null));
  stub(Employee, "find", (filter = {}) => {
    const ids = filter._id?.$in?.map(String);
    const matched = Object.values(employees).filter((employee) => !ids || ids.includes(String(employee._id)));
    return makeChain(matched);
  });
  stub(Employee, "findOne", (filter) => {
    if (filter?.user) {
      const user = users[String(filter.user)];
      return makeChain(user?.employee ?? null);
    }
    if (filter?._id) return makeChain(employees[String(filter._id)] ?? null);
    return makeChain(null);
  });

  stub(Employee, "findByIdAndUpdate", async (id, update) => ({ ...(employees[String(id)] ?? {}), ...update }));
  stub(Project, "aggregate", async () => []);
  stub(Project, "findById", () => makeChain(null));
  stub(Client, "findByIdAndUpdate", async (id, update) => ({ ...(clientsStore.get(String(id)) ?? {}), ...update }));

  // Lead stubs
  let leadCounter = 0;
  stub(Lead, "countDocuments", async (filter = {}) => {
    return [...leadsStore.values()].filter((lead) => {
      if (filter.assignedEmployeeId && String(lead.assignedEmployeeId) !== String(filter.assignedEmployeeId)) return false;
      if (filter.createdByEmployeeId && String(lead.createdByEmployeeId) !== String(filter.createdByEmployeeId)) return false;
      return true;
    }).length;
  });
  stub(Lead, "find", (filter = {}) => {
    const rows = [...leadsStore.values()].filter((lead) => {
      if (filter.phone && lead.phone !== filter.phone) return false;
      if (filter._id?.$ne && String(lead._id) === String(filter._id.$ne)) return false;
      if (filter.assignedEmployeeId && String(lead.assignedEmployeeId) !== String(filter.assignedEmployeeId)) return false;
      return true;
    });
    return makeChain(rows);
  });
  stub(Lead, "findOne", (filter = {}) => {
    const hit = [...leadsStore.values()].find((lead) => {
      if (filter._id && String(lead._id) !== String(filter._id)) return false;
      if (filter.assignedEmployeeId && String(lead.assignedEmployeeId) !== String(filter.assignedEmployeeId)) return false;
      return true;
    }) ?? null;
    return makeChain(hit);
  });
  stub(Lead, "findById", (id) => makeChain(leadsStore.get(String(id)) ?? null));
  stub(Lead, "updateOne", (filter, update) => {
    const doc = leadsStore.get(String(filter._id));
    if (doc && update?.$set) Object.assign(doc, update.$set);
    if (doc && update?.$push?.activities) doc.activities.push(update.$push.activities);
    return makeChain({ modifiedCount: doc ? 1 : 0 });
  });
  stub(Lead, "create", async (payload) => {
    leadCounter += 1;
    const _id = oid();
    const doc = makeMutableDoc({
      _id,
      id: String(_id),
      leadCode: `LD-T-${leadCounter}`,
      status: "New",
      priority: "MEDIUM",
      notes: "",
      internalRemarks: "",
      budget: 50000,
      reassignmentHistory: [],
      createdAt: new Date(),
      updatedAt: new Date(),
      ...payload,
    });
    leadsStore.set(String(_id), doc);
    return doc;
  });

  // Client / Quotation / Work stubs
  stub(Client, "findOne", (filter = {}) => {
    const hit = [...clientsStore.values()].find((c) => {
      if (filter.phone && c.phone !== filter.phone) return false;
      if (filter.email && c.email !== filter.email) return false;
      return true;
    }) ?? null;
    return makeChain(hit);
  });
  stub(Client, "create", async (payload) => {
    const _id = oid();
    const doc = makeMutableDoc({ _id, id: String(_id), ...payload });
    clientsStore.set(String(_id), doc);
    return doc;
  });
  stub(Client, "findById", (id) => makeChain(clientsStore.get(String(id)) ?? null));
  stub(PaymentRecord, "exists", async (filter = {}) => {
    const hit = [...paymentRecordsStore.values()].find((record) =>
      filter.workId && String(record.workId) === String(filter.workId)
    );
    return hit ? { _id: hit._id } : null;
  });
  stub(PaymentRecord, "create", async (payload) => {
    const record = { _id: oid(), ...payload };
    paymentRecordsStore.set(String(record._id), record);
    return record;
  });
  stub(PaymentRecord, "findOne", (filter = {}) => makeChain(
    [...paymentRecordsStore.values()].find((record) =>
      (!filter.sourceKey || record.sourceKey === filter.sourceKey) &&
      (!filter._id || String(record._id) === String(filter._id))
    ) ?? null
  ));
  stub(PaymentRecord, "find", () => makeChain([...paymentRecordsStore.values()]));
  stub(FinalBill, "findOne", () => makeChain(null));
  stub(Quotation, "countDocuments", async () => quotationsStore.size);
  stub(Quotation, "findOne", (filter = {}) => {
    const hit = [...quotationsStore.values()].find((q) => {
      if (filter._id && String(q._id) !== String(filter._id)) return false;
      if (filter.leadId && String(q.leadId) !== String(filter.leadId)) return false;
      return true;
    }) ?? null;
    return makeChain(hit);
  });
  stub(Quotation, "findById", (id) => makeChain(quotationsStore.get(String(id)) ?? null));
  const applyMongoUpdate = (doc, update) => {
    if (update.$set) Object.assign(doc, update.$set);
    if (update.$unset) {
      for (const k of Object.keys(update.$unset)) delete doc[k];
    }
    if (update.$push) {
      for (const [k, v] of Object.entries(update.$push)) {
        if (!Array.isArray(doc[k])) doc[k] = [];
        doc[k].push(v);
      }
    }
    return doc;
  };
  stub(Quotation, "findOneAndUpdate", (filter, update) => {
    const doc = quotationsStore.get(String(filter._id));
    if (!doc) return makeChain(null);
    if (filter.version !== undefined && doc.version !== filter.version) return makeChain(null);
    if (filter.status !== undefined && doc.status !== filter.status) return makeChain(null);
    applyMongoUpdate(doc, update);
    return makeChain(doc);
  });
  stub(Quotation, "updateOne", async (filter, update) => {
    const doc = quotationsStore.get(String(filter._id));
    if (!doc) return { modifiedCount: 0 };
    if (filter.version !== undefined && doc.version !== filter.version) return { modifiedCount: 0 };
    if (filter.status !== undefined && doc.status !== filter.status) return { modifiedCount: 0 };
    if (filter.convertedWorkId === null && doc.convertedWorkId != null) return { modifiedCount: 0 };
    applyMongoUpdate(doc, update);
    return { modifiedCount: 1 };
  });

  let workCounter = 0;
  stub(Work, "countDocuments", async () => worksStore.size);
  stub(Work, "findById", (id) => makeChain(worksStore.get(String(id)) ?? null));
  stub(Work, "find", (filter = {}) => {
    const rows = [...worksStore.values()].filter((w) => {
      if (filter.leadId && String(w.leadId) !== String(filter.leadId)) return false;
      if (filter.employeeId && String(w.employeeId) !== String(filter.employeeId)) return false;
      return true;
    });
    return makeChain(rows);
  });
  stub(Work, "findOne", (filter = {}) => {
    const hit = [...worksStore.values()].find((w) => {
      if (filter._id && String(w._id) !== String(filter._id)) return false;
      if (filter.employeeId && String(w.employeeId) !== String(filter.employeeId)) return false;
      if (filter.quotationId && String(w.quotationId) !== String(filter.quotationId)) return false;
      if (filter.quotationVersion !== undefined && w.quotationVersion !== filter.quotationVersion) return false;
      return true;
    }) ?? null;
    return makeChain(hit);
  });
  stub(Work, "findOneAndUpdate", (filter, update) => {
    const doc = worksStore.get(String(filter._id));
    if (!doc) return makeChain(null);
    applyMongoUpdate(doc, update);
    return makeChain(doc);
  });
  stub(Work.prototype, "save", async function saveWorkStub() {
    for (const existing of worksStore.values()) {
      if (
        this.quotationId &&
        String(existing.quotationId) === String(this.quotationId) &&
        existing.quotationVersion === this.quotationVersion &&
        String(existing._id) !== String(this._id)
      ) {
        const err = new Error("duplicate quotation conversion");
        err.code = 11000;
        throw err;
      }
    }
    if (!this.code) {
      workCounter += 1;
      this.code = `WRK-2026-0${workCounter}`;
    }
    const plain = makeMutableDoc({
      ...this.toObject({ virtuals: true }),
      _id: this._id,
      id: String(this._id),
      code: this.code,
    });
    worksStore.set(String(this._id), plain);
    return this;
  });
  stub(Work, "create", async (docs) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    const created = arr.map((payload) => {
      for (const existing of worksStore.values()) {
        if (payload.quotationId && String(existing.quotationId) === String(payload.quotationId) && existing.quotationVersion === payload.quotationVersion) {
          const err = new Error("duplicate quotation conversion");
          err.code = 11000;
          throw err;
        }
      }
      workCounter += 1;
      const _id = oid();
      const doc = makeMutableDoc({
        _id,
        id: String(_id),
        code: `WRK-2026-0${workCounter}`,
        status: "ASSIGNED",
        progress: 0,
        createdAt: new Date(),
        ...payload,
      });
      worksStore.set(String(_id), doc);
      return doc;
    });
    return Array.isArray(docs) ? created : created[0];
  });
  stub(Work, "deleteOne", async (filter) => {
    worksStore.delete(String(filter._id));
    return { deletedCount: 1 };
  });

  // Remaining Analytics & Side-Effect stubs
  stub(Lead, "distinct", async (_field, filter = {}) => {
    return [...leadsStore.values()]
      .filter((lead) => !filter.assignedEmployeeId || String(lead.assignedEmployeeId) === String(filter.assignedEmployeeId))
      .map((lead) => lead._id);
  });
  stub(Lead, "aggregate", async () => [{ total: [{ count: leadsStore.size }], byStatus: [] }]);
  stub(Employee, "countDocuments", async () => 3);
  stub(Conversation, "countDocuments", async () => 0);
  stub(Conversation, "aggregate", async () => []);
  stub(Message, "countDocuments", async () => 0);
  stub(LeadFollowUp, "countDocuments", async () => 1);
  stub(LeadFollowUp, "find", () => makeChain([]));
  stub(LeadVisit, "countDocuments", async () => 1);
  stub(LeadVisit, "updateMany", () => makeChain({ modifiedCount: 0 }));
  stub(LeadVisit, "find", () => makeChain([]));
  stub(Quotation, "aggregate", async () => []);
  stub(Work, "aggregate", async () => []);

  const adminToken = signAccessToken(users[String(ADMIN_USER_ID)]);
  const salesToken = signAccessToken(users[String(SALES_USER_ID)]);
  const execToken = signAccessToken(users[String(EXEC_USER_ID)]);
  const otherToken = signAccessToken(users[String(OTHER_USER_ID)]);
  const inactiveToken = signAccessToken(users[String(INACTIVE_USER_ID)]);

  // 1 & 2. Anonymous and inactive employee cannot create leads
  const anonRes = await jsonReq(baseUrl, "POST", "/api/leads", {
    body: { clientName: "Anon Lead", phone: "9876543210", service: "Hoarding", requirement: "Billboard" },
  });
  assert.equal(anonRes.status, 401);

  const inactiveRes = await jsonReq(baseUrl, "POST", "/api/leads", {
    token: inactiveToken,
    body: { clientName: "Inactive Lead", phone: "9876543210", service: "Hoarding", requirement: "Billboard" },
  });
  assert.equal(inactiveRes.status, 401);

  // 3. Employee manual lead creation rejects spoofed creator/assignee/creationSource in payload (or forces JWT values)
  const spoofAttempt = await jsonReq(baseUrl, "POST", "/api/leads", {
    token: salesToken,
    headers: { "Idempotency-Key": "emp-lead-1" },
    body: {
      clientName: "Apex Motors",
      phone: "+91 98111 22233",
      service: "Hoarding",
      requirement: "Highway billboard near ring road",
      source: "EMPLOYEE_MANUAL",
      creationSource: "ADMIN_MANUAL",
      createdBy: String(ADMIN_USER_ID),
      createdByEmployeeId: String(OTHER_EMP_ID),
      assignedEmployeeId: String(OTHER_EMP_ID),
      internalRemarks: "Secret internal margin note",
      budget: "999999",
      locationAddress: "Ring Road Gate 4",
      preferredContactTime: "10 AM - 12 PM",
      notes: "Client asked for illuminated vinyl",
    },
  });
  assert.equal(spoofAttempt.status, 201);
  const createdLead = spoofAttempt.json.data;
  const createdLeadId = String(createdLead._id);
  assert.equal(createdLead.creationSource, "EMPLOYEE_MANUAL");
  assert.equal(String(createdLead.createdByEmployeeId), String(SALES_EMP_ID));
  assert.equal(String(createdLead.assignedEmployeeId), String(SALES_EMP_ID));
  assert.equal(createdLead.createdByRole, "EMPLOYEE");
  // Sensitive fields hidden from employee response
  assert.equal(createdLead.internalRemarks, undefined);
  assert.equal(createdLead.budget, undefined);

  // Idempotent replay prevents duplicate Lead creation
  const replayRes = await jsonReq(baseUrl, "POST", "/api/leads", {
    token: salesToken,
    headers: { "Idempotency-Key": "emp-lead-1" },
    body: {
      clientName: "Apex Motors",
      phone: "+91 98111 22233",
      service: "Hoarding",
      requirement: "Highway billboard near ring road",
    },
  });
  assert.equal(replayRes.status, 200);
  assert.equal(leadsStore.size, 1);

  // 4. Employee cannot PATCH Admin-only fields -> 422
  const forbiddenPatch = await jsonReq(baseUrl, "PATCH", `/api/leads/${createdLeadId}`, {
    token: salesToken,
    body: { budget: 120000 },
  });
  assert.equal(forbiddenPatch.status, 422);

  // 5. Visibility: Admin sees it (200), owner sees it (200), other Employee denied (404)
  const adminGetLead = await jsonReq(baseUrl, "GET", `/api/leads/${createdLeadId}`, { token: adminToken });
  assert.equal(adminGetLead.status, 200);
  const ownerGetLead = await jsonReq(baseUrl, "GET", `/api/leads/${createdLeadId}`, { token: salesToken });
  assert.equal(ownerGetLead.status, 200);
  const otherGetLead = await jsonReq(baseUrl, "GET", `/api/leads/${createdLeadId}`, { token: otherToken });
  assert.equal(otherGetLead.status, 404);

  // 6. Reassignment preserves original creator & records history
  const reassignRes = await jsonReq(baseUrl, "POST", `/api/leads/${createdLeadId}/assign`, {
    token: adminToken,
    body: { employeeId: String(OTHER_EMP_ID), reason: "Territory rebalance" },
  });
  assert.equal(reassignRes.status, 200);
  assert.equal(String(reassignRes.json.data.assignedEmployeeId), String(OTHER_EMP_ID));
  assert.equal(String(reassignRes.json.data.createdByEmployeeId), String(SALES_EMP_ID));
  assert.equal(reassignRes.json.data.reassignmentHistory.length, 2);
  assert.equal(String(reassignRes.json.data.reassignmentHistory[1].fromEmployeeId), String(SALES_EMP_ID));
  assert.equal(String(reassignRes.json.data.reassignmentHistory[1].toEmployeeId), String(OTHER_EMP_ID));
  // Restore Sales Owner back to SALES_EMP_ID for quotation/work separation check
  await jsonReq(baseUrl, "POST", `/api/leads/${createdLeadId}/assign`, {
    token: adminToken,
    body: { employeeId: String(SALES_EMP_ID), reason: "Restore sales owner" },
  });

  // 7 & 8 & 9. Seed Client + Quotation to verify Approval != Acceptance and Atomic Conversion + Sales/Execution Separation
  const clientId = oid();
  clientsStore.set(String(clientId), makeMutableDoc({
    _id: clientId,
    name: "Apex Motors Pvt Ltd",
    phone: "+91 98111 22233",
    email: "apex@motors.example",
  }));

  const quoteId = oid();
  const quoteDoc = makeMutableDoc({
    _id: quoteId,
    quotationNumber: "QUO-2026-0001",
    version: 1,
    leadId: oid(),
    leadCode: createdLead.leadCode,
    clientId,
    clientDetails: { name: "Apex Motors", company: "Apex Motors Pvt Ltd", phone: "+91 98111 22233" },
    lineItems: [{ id: oid(), serviceName: "Hoarding", quantityMilli: 1000, unit: "Unit", unitRatePaise: 5000000, discountPaise: 0, taxPaise: 900000, totalPaise: 5900000 }],
    totals: { subtotalPaise: 5000000, discountTotalPaise: 0, taxTotalPaise: 900000, grandTotalPaise: 5900000 },
    validFrom: new Date(),
    validUntil: new Date(Date.now() + 14 * 86400_000),
    status: "PENDING_APPROVAL",
    approvalStatus: "PENDING",
    customerDecisionStatus: "NOT_SENT",
    customerDecisionHistory: [],
    history: [],
    createdBy: SALES_USER_ID,
    assignedSalesEmployeeId: SALES_EMP_ID,
    assignedTo: SALES_EMP_ID,
    versions: [{
      version: 1,
      status: "PENDING_APPROVAL",
      approvalStatus: "PENDING",
      customerDecisionStatus: "NOT_SENT",
      lineItems: [{ id: oid(), serviceName: "Hoarding", totalPaise: 5900000 }],
      totals: { grandTotalPaise: 5900000 },
    }],
  });
  quoteDoc.leadId = createdLead._id;
  quotationsStore.set(String(quoteId), quoteDoc);

  // Employee cannot approve quotation -> 403
  const empApprove = await jsonReq(baseUrl, "POST", `/api/quotations/${quoteId}/approve`, {
    token: salesToken,
    headers: { "Idempotency-Key": "idem-emp-app-000001" },
  });
  assert.equal(empApprove.status, 403);

  // Admin approves internally
  const admApprove = await jsonReq(baseUrl, "POST", `/api/quotations/${quoteId}/approve`, {
    token: adminToken,
    headers: { "Idempotency-Key": "idem-adm-app-000001" },
  });
  assert.equal(admApprove.status, 200);
  assert.equal(quoteDoc.approvalStatus, "APPROVED");
  assert.equal(quoteDoc.customerDecisionStatus, "NOT_SENT");

  // Internally APPROVED quotation CANNOT be converted without Customer Acceptance -> 409
  const earlyConvert = await jsonReq(baseUrl, "POST", `/api/quotations/${quoteId}/convert-to-work`, {
    token: adminToken,
    headers: { "Idempotency-Key": "idem-conv-early-0001" },
    body: {
      title: "Apex Highway Hoarding",
      priority: "HIGH",
      deadline: new Date(Date.now() + 7 * 86400_000).toISOString(),
      employeeId: String(EXEC_EMP_ID),
    },
  });
  assert.equal(earlyConvert.status, 409);

  // Mark sent, verify unauthorized Employee cannot record Customer Decision -> 404; Sales Employee cannot self-verify or convert -> 403
  await jsonReq(baseUrl, "POST", `/api/quotations/${quoteId}/sent`, {
    token: adminToken,
    headers: { "Idempotency-Key": "idem-adm-sent-00001" },
    body: { sentMethod: "EMAIL" },
  });
  assert.equal(quoteDoc.customerDecisionStatus, "SENT");

  const otherCustDecision = await jsonReq(baseUrl, "POST", `/api/quotations/${quoteId}/customer-decision`, {
    token: otherToken,
    headers: { "Idempotency-Key": "idem-other-cd-00001" },
    body: { decision: "ACCEPTED", evidenceType: "EMAIL", evidenceReference: "Spoof" },
  });
  assert.ok([403, 404].includes(otherCustDecision.status));

  // Admin records Customer Acceptance
  const admAccept = await jsonReq(baseUrl, "POST", `/api/quotations/${quoteId}/customer-decision`, {
    token: adminToken,
    headers: { "Idempotency-Key": "idem-adm-cd-0000001" },
    body: { decision: "ACCEPTED", evidenceType: "EMAIL", evidenceReference: "Re: Signed PO #88", note: "Approved via email" },
  });
  assert.equal(admAccept.status, 200);
  assert.equal(quoteDoc.status, "ACCEPTED");
  assert.equal(quoteDoc.customerDecisionStatus, "ACCEPTED");
  assert.equal(quoteDoc.customerDecisionHistory.length, 1);

  const empVerify = await jsonReq(baseUrl, "POST", `/api/quotations/${quoteId}/verify-customer-decision`, {
    token: salesToken,
    headers: { "Idempotency-Key": "idem-emp-verify-001" },
    body: { note: "Unauthorized verify" },
  });
  assert.equal(empVerify.status, 403);

  // Employee cannot convert quotation -> 403
  const empConvert = await jsonReq(baseUrl, "POST", `/api/quotations/${quoteId}/convert-to-work`, {
    token: salesToken,
    headers: { "Idempotency-Key": "idem-emp-conv-00001" },
    body: { title: "Unauthorized", priority: "MEDIUM", deadline: new Date(Date.now() + 7 * 86400_000).toISOString() },
  });
  assert.equal(empConvert.status, 403);

  // Admin converts Accepted Quotation to Work Order assigned to EXEC_EMP_ID
  const admConvert = await jsonReq(baseUrl, "POST", `/api/quotations/${quoteId}/convert-to-work`, {
    token: adminToken,
    headers: { "Idempotency-Key": "idem-adm-conv-00001" },
    body: {
      title: "Apex Motors Hoarding Production",
      priority: "HIGH",
      deadline: new Date(Date.now() + 10 * 86400_000).toISOString(),
      employeeId: String(EXEC_EMP_ID),
      teamDepartment: "Production",
      scope: "Print & erect 20x10 hoarding",
    },
  });
  assert.equal(admConvert.status, 201);
  const convertedWork = admConvert.json.data.work;
  assert.equal(String(convertedWork.employeeId), String(EXEC_EMP_ID));
  assert.equal(String(convertedWork.salesEmployeeId), String(SALES_EMP_ID));
  assert.equal(paymentRecordsStore.size, 1);
  assert.equal([...paymentRecordsStore.values()][0].amountDuePaise, 5900000);
  // CRITICAL: Lead Sales Ownership MUST NOT be overwritten by Execution Employee!
  assert.equal(String(leadsStore.get(createdLeadId).assignedEmployeeId), String(SALES_EMP_ID));

  // Duplicate conversion with new key returns 409; same key returns 200 idempotent replay
  const dupConvertNewKey = await jsonReq(baseUrl, "POST", `/api/quotations/${quoteId}/convert-to-work`, {
    token: adminToken,
    headers: { "Idempotency-Key": "idem-adm-conv-00002" },
    body: {
      title: "Duplicate",
      priority: "LOW",
      deadline: new Date(Date.now() + 10 * 86400_000).toISOString(),
      employeeId: String(EXEC_EMP_ID),
    },
  });
  assert.equal(dupConvertNewKey.status, 409);

  const dupConvertReplay = await jsonReq(baseUrl, "POST", `/api/quotations/${quoteId}/convert-to-work`, {
    token: adminToken,
    headers: { "Idempotency-Key": "idem-adm-conv-00001" },
    body: {
      title: "Apex Motors Hoarding Production",
      priority: "HIGH",
      deadline: new Date(Date.now() + 10 * 86400_000).toISOString(),
      employeeId: String(EXEC_EMP_ID),
      teamDepartment: "Production",
      scope: "Print & erect 20x10 hoarding",
    },
  });
  assert.equal(dupConvertReplay.status, 200);
  assert.equal(worksStore.size, 1);

  // Manual createWork also preserves Lead Sales Ownership
  const manualWorkRes = await jsonReq(baseUrl, "POST", "/api/works", {
    token: adminToken,
    body: {
      title: "Separate Installation Order",
      service: "Hoarding",
      clientId: String(clientId),
      leadId: createdLeadId,
      employeeId: String(OTHER_EMP_ID),
      priority: "MEDIUM",
      deadline: new Date(Date.now() + 5 * 86400_000).toISOString(),
    },
  });
  assert.equal(manualWorkRes.status, 201);
  assert.equal(String(leadsStore.get(createdLeadId).assignedEmployeeId), String(SALES_EMP_ID));

  // 10. Work assignee (EXEC_EMP_ID) CANNOT view unrelated Sales Lead, and cross-employee Work progress is denied
  const execLeadAccess = await jsonReq(baseUrl, "GET", `/api/leads/${createdLeadId}`, { token: execToken });
  assert.equal(execLeadAccess.status, 404);

  const crossEmpWorkProgress = await jsonReq(baseUrl, "PATCH", `/api/works/${convertedWork.id}/progress`, {
    token: otherToken,
    body: { progress: 50, progressNote: "Unauthorized update" },
  });
  assert.equal(crossEmpWorkProgress.status, 404);

  // 11. Dashboard endpoints enforce strict role isolation
  const empHitAdminDash = await jsonReq(baseUrl, "GET", "/api/analytics/dashboard", { token: salesToken });
  assert.equal(empHitAdminDash.status, 403);
  const adminHitAdminDash = await jsonReq(baseUrl, "GET", "/api/analytics/dashboard", { token: adminToken });
  assert.equal(adminHitAdminDash.status, 200);

  const adminHitEmpDash = await jsonReq(baseUrl, "GET", "/api/analytics/employee-dashboard", { token: adminToken });
  assert.equal(adminHitEmpDash.status, 200);
  assert.equal(adminHitEmpDash.json.data.myLeads, 0);

  const salesHitEmpDash = await jsonReq(baseUrl, "GET", "/api/analytics/employee-dashboard", { token: salesToken });
  assert.equal(salesHitEmpDash.status, 200);
  assert.equal(typeof salesHitEmpDash.json.data.myLeads, "number");
  assert.equal(typeof salesHitEmpDash.json.data.leadsCreatedByMe, "number");
});
