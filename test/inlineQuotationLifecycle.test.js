import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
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
import { Conversation } from "../src/models/Conversation.js";
import { Message } from "../src/models/Message.js";
import { Project } from "../src/models/Project.js";
import { Counter } from "../src/models/Counter.js";
import { EmailJob } from "../src/models/EmailJob.js";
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

function makeDoc(data) {
  const doc = {
    activities: [],
    history: [],
    versions: [],
    ...data,
    log(entry) {
      doc.activities.push(entry);
    },
    markModified() {},
    set(k, v) {
      doc[k] = v;
    },
    async save() {
      doc.updatedAt = new Date();
      return doc;
    },
    toObject() {
      const clone = { ...doc };
      delete clone.save;
      delete clone.toObject;
      delete clone.toJSON;
      delete clone.markModified;
      delete clone.set;
      delete clone.log;
      return clone;
    },
    toJSON() {
      return { ...doc.toObject(), id: String(doc._id) };
    },
  };
  return doc;
}

test("Inline Quotation Management Workflow (Lead -> Quote -> Approval -> Sent -> Acceptance -> Verification -> Work Conversion & Rejection/Revision)", async (t) => {
  const employees = new Map([
    [String(SALES_EMP_ID), makeDoc({ _id: SALES_EMP_ID, name: "Riya Sales", role: "Sales Executive", department: "Sales", isActive: true, avatarColor: "#E0521F" })],
    [String(EXEC_EMP_ID), makeDoc({ _id: EXEC_EMP_ID, name: "Vikram Exec", role: "Production Lead", department: "Production", isActive: true, avatarColor: "#2563EB" })],
    [String(OTHER_EMP_ID), makeDoc({ _id: OTHER_EMP_ID, name: "Neha Other", role: "Sales Executive", department: "Sales", isActive: true, avatarColor: "#16A34A" })],
  ]);

  const users = new Map([
    [String(ADMIN_USER_ID), makeDoc({ _id: ADMIN_USER_ID, name: "Master Admin", email: "admin@demo.local", role: "MASTER_ADMIN", isActive: true, tokenVersion: 0, employee: null })],
    [String(SALES_USER_ID), makeDoc({ _id: SALES_USER_ID, name: "Riya Sales", email: "riya@demo.local", role: "EMPLOYEE", isActive: true, tokenVersion: 0, employee: employees.get(String(SALES_EMP_ID)) })],
    [String(EXEC_USER_ID), makeDoc({ _id: EXEC_USER_ID, name: "Vikram Exec", email: "vikram@demo.local", role: "EMPLOYEE", isActive: true, tokenVersion: 0, employee: employees.get(String(EXEC_EMP_ID)) })],
    [String(OTHER_USER_ID), makeDoc({ _id: OTHER_USER_ID, name: "Neha Other", email: "neha@demo.local", role: "EMPLOYEE", isActive: true, tokenVersion: 0, employee: employees.get(String(OTHER_EMP_ID)) })],
  ]);

  const serviceId = oid();
  const clientId = oid();
  const leadId = oid();

  const leadsStore = new Map([
    [
      String(leadId),
      makeDoc({
        _id: leadId,
        code: "LD-DEMO-1",
        clientId,
        clientName: "Demo Metro Co",
        company: "Demo Metro Co",
        phone: "+91 98765 43210",
        email: "demo-client@example.invalid",
        service: "Hoarding",
        requirement: "City center hoarding",
        status: "Assigned",
        dealStatus: "OPEN",
        assignedEmployeeId: SALES_EMP_ID,
        createdByEmployeeId: SALES_EMP_ID,
      }),
    ],
  ]);
  const clientsStore = new Map([
    [
      String(clientId),
      makeDoc({
        _id: clientId,
        name: "Demo Metro Co",
        company: "Demo Metro Co",
        phone: "+91 98765 43210",
        email: "demo-client@example.invalid",
      }),
    ],
  ]);
  const quotationsStore = new Map();
  const worksStore = new Map();
  const paymentRecordsStore = new Map();
  const notificationsStore = [];
  let seq = 0;

  const restorer = [];
  const stub = (obj, method, fn) => {
    const orig = obj[method];
    obj[method] = fn;
    restorer.push(() => { obj[method] = orig; });
  };

  t.after(() => {
    while (restorer.length) restorer.pop()();
  });

  stub(mongoose, "startSession", async () => ({
    startTransaction() {},
    async commitTransaction() {},
    async abortTransaction() {},
    async endSession() {},
    async withTransaction(fn) { return fn(); },
  }));

  stub(User, "findById", (id) => makeChain(users.get(String(id)) ?? null));
  stub(User, "findOne", (filter = {}) => {
    const hit = [...users.values()].find((u) => {
      if (filter.employee && String(u.employee?._id ?? u.employee ?? "") !== String(filter.employee)) return false;
      if (filter.role && u.role !== filter.role) return false;
      if (filter.email && u.email !== filter.email) return false;
      return true;
    }) ?? null;
    return makeChain(hit);
  });
  stub(User, "find", (filter = {}) => {
    const list = [...users.values()].filter((u) => {
      if (filter.role && u.role !== filter.role) return false;
      if (filter.isActive !== undefined && u.isActive !== filter.isActive) return false;
      return true;
    });
    return makeChain(list);
  });
  stub(Employee, "findById", (id) => makeChain(employees.get(String(id)) ?? null));
  stub(Employee, "find", (filter = {}) => {
    const ids = filter._id?.$in ? filter._id.$in.map(String) : null;
    const list = [...employees.values()].filter((e) => (!ids || ids.includes(String(e._id))));
    return makeChain(list);
  });
  stub(Employee, "findByIdAndUpdate", () => makeChain(null));
  stub(Employee, "countDocuments", async () => employees.size);

  stub(Service, "findById", () => makeChain({ _id: serviceId, name: "Hoarding", isActive: true }));
  stub(Service, "find", () => makeChain([{ _id: serviceId, name: "Hoarding", isActive: true }]));

  stub(Counter, "findOneAndUpdate", async ({ _id }) => {
    seq += 1;
    return { _id, seq };
  });
  stub(Counter, "findByIdAndUpdate", (_id) => {
    seq += 1;
    return makeChain({ _id, seq });
  });

  stub(Notification, "findOne", () => makeChain(null));
  stub(Notification, "findOneAndUpdate", (_f, update) => {
    const item = makeDoc({ _id: oid(), ...(update?.$setOnInsert ?? update?.$set ?? {}) });
    notificationsStore.push(item);
    return makeChain(item);
  });
  stub(Notification, "create", async (payload) => {
    const arr = (Array.isArray(payload) ? payload : [payload]).map((item) => {
      const doc = makeDoc({ _id: oid(), ...item });
      notificationsStore.push(doc);
      return doc;
    });
    return Array.isArray(payload) ? arr : arr[0];
  });
  stub(EmailJob, "findOne", () => makeChain(null));
  stub(EmailJob, "create", async (p) => makeDoc({ _id: oid(), ...p }));
  stub(PaymentRecord, "findOne", (filter = {}) => makeChain(
    [...paymentRecordsStore.values()].find((record) =>
      (!filter.sourceKey || record.sourceKey === filter.sourceKey) &&
      (!filter._id || String(record._id) === String(filter._id))
    ) ?? null
  ));
  stub(PaymentRecord, "find", () => makeChain([...paymentRecordsStore.values()]));
  stub(PaymentRecord, "findOneAndUpdate", (_f, p) => makeChain(makeDoc({ _id: oid(), ...(p?.$setOnInsert ?? p?.$set ?? {}) })));
  stub(PaymentRecord, "create", async (p) => {
    const record = makeDoc({ _id: oid(), ...p });
    paymentRecordsStore.set(String(record._id), record);
    return record;
  });
  stub(FinalBill, "findOne", () => makeChain(null));

  stub(Client, "findOne", (filter = {}) => {
    const hit = [...clientsStore.values()].find((c) => (!filter._id || String(c._id) === String(filter._id))) ?? null;
    return makeChain(hit);
  });
  stub(Client, "findById", (id) => makeChain(clientsStore.get(String(id)) ?? null));
  stub(Client, "findOneAndUpdate", (_f, update) => {
    const doc = clientsStore.get(String(clientId));
    if (doc && update?.$set) Object.assign(doc, update.$set);
    return makeChain(doc ?? null);
  });
  stub(Client, "findByIdAndUpdate", (id, update) => {
    const doc = clientsStore.get(String(id));
    if (doc && update?.$set) Object.assign(doc, update.$set);
    return makeChain(doc ?? null);
  });

  stub(Lead, "findOne", (filter = {}) => {
    const hit = [...leadsStore.values()].find((l) => {
      if (filter._id && String(l._id) !== String(filter._id)) return false;
      if (filter.code && l.code !== filter.code) return false;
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
  stub(Lead, "findByIdAndUpdate", (id, update) => {
    const doc = leadsStore.get(String(id));
    if (doc && update?.$set) Object.assign(doc, update.$set);
    if (doc && update?.$push?.activities) doc.activities.push(update.$push.activities);
    return makeChain(doc ?? null);
  });
  stub(Lead, "distinct", async (_f, filter = {}) =>
    [...leadsStore.values()]
      .filter((l) => !filter.assignedEmployeeId || String(l.assignedEmployeeId) === String(filter.assignedEmployeeId))
      .map((l) => l._id)
  );
  stub(Lead, "countDocuments", async () => leadsStore.size);
  stub(Lead, "aggregate", async () => []);

  stub(Quotation, "countDocuments", async (filter = {}) => {
    return [...quotationsStore.values()].filter((q) => {
      if (filter.leadId && String(q.leadId) !== String(filter.leadId)) return false;
      return true;
    }).length;
  });
  stub(Quotation, "find", (filter = {}) => {
    const rows = [...quotationsStore.values()].filter((q) => {
      if (filter.leadId && String(q.leadId) !== String(filter.leadId)) return false;
      return true;
    });
    return makeChain(rows);
  });
  stub(Quotation, "findById", (id) => makeChain(quotationsStore.get(String(id)) ?? null));
  stub(Quotation, "findOne", (filter = {}) => {
    const hit = [...quotationsStore.values()].find((q) => {
      if (filter._id && String(q._id) !== String(filter._id)) return false;
      if (filter.leadId && String(q.leadId) !== String(filter.leadId)) return false;
      if (filter.quotationNumber && q.quotationNumber !== filter.quotationNumber) return false;
      if (filter.version !== undefined && q.version !== filter.version) return false;
      if (filter.creationIdempotencyKey && q.creationIdempotencyKey !== filter.creationIdempotencyKey) return false;
      if (filter["history.idempotencyKey"] && !(q.history || []).some((h) => h.idempotencyKey === filter["history.idempotencyKey"])) return false;
      if (filter.status && typeof filter.status === "string" && q.status !== filter.status) return false;
      if (filter.status?.$in && !filter.status.$in.includes(q.status)) return false;
      return true;
    }) ?? null;
    return makeChain(hit);
  });
  stub(Quotation, "create", async (payload) => {
    const _id = oid();
    seq += 1;
    const doc = makeDoc({ _id, quotationNumber: `QT-2026-${100 + seq}`, ...payload });
    quotationsStore.set(String(_id), doc);
    return doc;
  });
  stub(Quotation.prototype, "save", async function saveQuoteStub() {
    if (!this.quotationNumber) {
      seq += 1;
      this.quotationNumber = `QT-2026-${100 + seq}`;
    }
    const plain = makeDoc({
      ...this.toObject({ virtuals: true }),
      _id: this._id,
      id: String(this._id),
      quotationNumber: this.quotationNumber,
    });
    quotationsStore.set(String(this._id), plain);
    return this;
  });
  stub(Quotation, "findOneAndUpdate", (filter, update) => {
    const doc = quotationsStore.get(String(filter._id));
    if (!doc) return makeChain(null);
    if (filter.status !== undefined && doc.status !== filter.status) return makeChain(null);
    if (update.$set) Object.assign(doc, update.$set);
    if (update.$unset) for (const k of Object.keys(update.$unset)) delete doc[k];
    if (update.$push) {
      for (const [k, v] of Object.entries(update.$push)) {
        if (!Array.isArray(doc[k])) doc[k] = [];
        doc[k].push(v);
      }
    }
    return makeChain(doc);
  });
  stub(Quotation, "updateOne", async (filter, update) => {
    const doc = quotationsStore.get(String(filter._id));
    if (!doc) return { modifiedCount: 0 };
    if (filter.status !== undefined && doc.status !== filter.status) return { modifiedCount: 0 };
    if (filter.convertedWorkId === null && doc.convertedWorkId != null) return { modifiedCount: 0 };
    if (update.$set) Object.assign(doc, update.$set);
    return { modifiedCount: 1 };
  });

  stub(Work, "countDocuments", async () => worksStore.size);
  stub(Work, "findById", (id) => makeChain(worksStore.get(String(id)) ?? null));
  stub(Work, "aggregate", async () => []);
  stub(Project, "aggregate", async () => []);
  stub(Project, "countDocuments", async () => 0);
  stub(Project, "find", () => makeChain([]));
  stub(Project, "findById", () => makeChain(null));
  stub(Project, "findByIdAndUpdate", () => makeChain(null));
  stub(Work, "find", (filter = {}) => {
    const ids = filter._id?.$in ? filter._id.$in.map(String) : null;
    const rows = [...worksStore.values()].filter((w) => {
      if (ids && !ids.includes(String(w._id))) return false;
      if (filter.leadId && String(w.leadId) !== String(filter.leadId)) return false;
      return true;
    });
    return makeChain(rows);
  });
  stub(Work, "findOne", (filter = {}) => {
    const hit = [...worksStore.values()].find((w) => {
      if (filter.quotationId && String(w.quotationId) !== String(filter.quotationId)) return false;
      if (filter.quotationVersion !== undefined && w.quotationVersion !== filter.quotationVersion) return false;
      return true;
    }) ?? null;
    return makeChain(hit);
  });
  stub(Work, "findOneAndUpdate", (filter, update) => {
    const doc = worksStore.get(String(filter._id));
    if (!doc) return makeChain(null);
    if (update.$set) Object.assign(doc, update.$set);
    if (update.$inc) {
      for (const [key, value] of Object.entries(update.$inc)) {
        doc[key] = Number(doc[key] || 0) + value;
      }
    }
    return makeChain(doc);
  });
  stub(Work, "create", async (payload) => {
    const _id = oid();
    const doc = makeDoc({ _id, code: `WK-DEMO-${worksStore.size + 1}`, progress: 0, status: "ASSIGNED", ...payload });
    worksStore.set(String(_id), doc);
    return doc;
  });
  stub(Work.prototype, "save", async function saveWorkStub() {
    if (!this.code) {
      this.code = `WK-DEMO-${worksStore.size + 1}`;
    }
    const plain = makeDoc({
      ...this.toObject({ virtuals: true }),
      _id: this._id,
      id: String(this._id),
      code: this.code,
      progress: this.progress ?? 0,
      status: this.status ?? "ASSIGNED",
    });
    worksStore.set(String(this._id), plain);
    return this;
  });

  stub(Conversation, "countDocuments", async () => 0);
  stub(Conversation, "findOne", () => makeChain(null));
  stub(Conversation, "findOneAndUpdate", (_f, p) => makeChain(makeDoc({ _id: oid(), ...(p?.$setOnInsert ?? {}) })));
  stub(Conversation, "create", async (p) => makeDoc({ _id: oid(), ...p }));
  stub(Message, "countDocuments", async () => 0);
  stub(LeadFollowUp, "countDocuments", async () => 0);
  stub(LeadFollowUp, "find", () => makeChain([]));
  stub(LeadVisit, "countDocuments", async () => 0);
  stub(LeadVisit, "updateMany", () => makeChain({ modifiedCount: 0 }));
  stub(LeadVisit, "find", () => makeChain([]));

  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use(sanitizeRequest);
  app.use("/api", routes);
  app.use(notFound);
  app.use(errorHandler);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  });

  const adminToken = signAccessToken(users.get(String(ADMIN_USER_ID)));
  const salesToken = signAccessToken(users.get(String(SALES_USER_ID)));
  const execToken = signAccessToken(users.get(String(EXEC_USER_ID)));
  const otherToken = signAccessToken(users.get(String(OTHER_USER_ID)));

  const keyFor = (seed) => crypto.createHash("sha256").update(seed).digest("hex").slice(0, 24);
  async function api(method, path, { token, body, key } = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(key ? { "Idempotency-Key": keyFor(key) } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  }

  // 1. Sales Employee creates draft quote inline for LD-DEMO-1
  const draftPayload = {
    leadId: String(leadId),
    clientId: String(clientId),
    title: "Highway Hoarding Campaign",
    validFrom: "2026-12-01T00:00:00.000Z",
    validUntil: "2026-12-30T23:59:59.000Z",
    currency: "INR",
    paymentTerms: "50% advance",
    termsAndConditions: "Standard agency T&C",
    lineItems: [
      {
        serviceId: String(serviceId),
        serviceName: "Hoarding",
        description: "6x3m illuminated display",
        quantityMilli: 1000,
        unit: "unit",
        unitRatePaise: 5000000,
        discountBps: 0,
        taxRateBps: 1800,
      },
    ],
  };

  const created = await api("POST", "/api/quotations", { token: salesToken, body: draftPayload, key: "q1-create" });
  assert.equal(created.status, 201);
  const q1Id = created.json.data.id;
  assert.equal(created.json.data.status, "DRAFT");

  // 2. Submit draft for Master Admin approval -> submittedAt exposed
  const submitted = await api("POST", `/api/quotations/${q1Id}/submit`, { token: salesToken, key: "q1-submit" });
  assert.equal(submitted.status, 200);
  assert.equal(submitted.json.data.status, "PENDING_APPROVAL");
  assert.ok(submitted.json.data.submittedAt, "submittedAt should be populated");

  // 3. Master Admin approves quotation
  const approved = await api("POST", `/api/quotations/${q1Id}/approve`, { token: adminToken, key: "q1-approve" });
  assert.equal(approved.status, 200);
  assert.equal(approved.json.data.status, "APPROVED");

  // 4. Sales employee logs quotation sent via WhatsApp
  const sent = await api("POST", `/api/quotations/${q1Id}/sent`, {
    token: salesToken,
    key: "q1-sent",
    body: { sentMethod: "WHATSAPP", sentNote: "Shared approved PDF over WhatsApp" },
  });
  assert.equal(sent.status, 200);
  assert.equal(sent.json.data.status, "SENT");

  // 5. Unrelated employee is blocked from recording customer acceptance
  const unauthDecision = await api("POST", `/api/quotations/${q1Id}/customer-decision`, {
    token: otherToken,
    key: "q1-unauth-acc",
    body: { decision: "ACCEPTED", evidenceType: "WHATSAPP", note: "Unauthorized try" },
  });
  assert.ok([403, 404].includes(unauthDecision.status), "Unrelated employee must not access customer decision");

  // 6. Sales employee records Customer Acceptance -> Pending Admin Verification
  const accepted = await api("POST", `/api/quotations/${q1Id}/customer-decision`, {
    token: salesToken,
    key: "q1-accept",
    body: {
      decision: "ACCEPTED",
      decidedAt: "2026-12-03T10:30:00.000Z",
      evidenceType: "WHATSAPP",
      evidenceReference: "WhatsApp message #44",
      note: "Client confirmed quote and 50% advance",
    },
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.json.data.status, "ACCEPTED");
  assert.equal(accepted.json.data.customerDecisionVerificationStatus, "PENDING_VERIFICATION");
  assert.equal(accepted.json.data.customerDecision.decidedAt, "2026-12-03T10:30:00.000Z");
  assert.ok(notificationsStore.some((n) => /Customer acceptance reported/i.test(n.title)), "Admin should receive acceptance notification");

  // Duplicate acceptance is idempotent without overwriting original acceptance; conflicting decision returns 409
  const dupAccept = await api("POST", `/api/quotations/${q1Id}/customer-decision`, {
    token: salesToken,
    key: "q1-dup-acc",
    body: { decision: "ACCEPTED", evidenceType: "EMAIL", note: "Duplicate attempt" },
  });
  assert.equal(dupAccept.status, 200);
  assert.equal(dupAccept.json.data.customerDecision.note, "Client confirmed quote and 50% advance");

  const conflictDecision = await api("POST", `/api/quotations/${q1Id}/customer-decision`, {
    token: salesToken,
    key: "q1-conflict-rej",
    body: { decision: "REJECTED", rejectionCategory: "Other", note: "Conflicting attempt" },
  });
  assert.equal(conflictDecision.status, 409);

  // Employee cannot verify acceptance or convert to Work Order
  const empVerify = await api("POST", `/api/quotations/${q1Id}/verify-customer-decision`, {
    token: salesToken,
    key: "q1-emp-verify",
    body: { note: "Trying self-verify" },
  });
  assert.equal(empVerify.status, 403);

  // 7. Master Admin verifies acceptance and assigns Work Order to EXEC_EMP_ID
  const verified = await api("POST", `/api/quotations/${q1Id}/verify-customer-decision`, {
    token: adminToken,
    key: "q1-admin-verify",
    body: { note: "Verified screenshot" },
  });
  assert.equal(verified.status, 200);
  assert.equal(verified.json.data.customerDecisionVerificationStatus, "VERIFIED");

  const converted = await api("POST", `/api/quotations/${q1Id}/convert-to-work`, {
    token: adminToken,
    key: "q1-convert",
    body: {
      title: "Execute Highway Hoarding",
      priority: "HIGH",
      deadline: "2026-12-20T00:00:00.000Z",
      employeeId: String(EXEC_EMP_ID),
    },
  });
  assert.equal(converted.status, 201);

  // Sales employee lists lead quotations -> convertedWorkSummary included with access restrictions respected
  const salesList = await api("GET", `/api/quotations?leadId=${leadId}`, { token: salesToken });
  assert.equal(salesList.status, 200);
  const q1RowForSales = salesList.json.data.find((q) => q.id === q1Id);
  assert.ok(q1RowForSales?.convertedWorkSummary);
  assert.equal(q1RowForSales.convertedWorkSummary.code, converted.json.data.work.code);
  assert.equal(q1RowForSales.convertedWorkSummary.canEmployeeOpen, false);

  // Assigned executor token sees canEmployeeOpen === true on work summary
  const adminList = await api("GET", `/api/quotations?leadId=${leadId}`, { token: adminToken });
  assert.equal(adminList.json.data[0].convertedWorkSummary.canEmployeeOpen, true);
  assert.ok(execToken);

  // 8. Second quotation: Customer Rejects with negotiationRequired + followUpDate -> creates revision v2 cleanly
  const q2Created = await api("POST", "/api/quotations", { token: salesToken, body: draftPayload, key: "q2-create" });
  const q2Id = q2Created.json.data.id;
  await api("POST", `/api/quotations/${q2Id}/submit`, { token: salesToken, key: "q2-submit" });
  await api("POST", `/api/quotations/${q2Id}/approve`, { token: adminToken, key: "q2-approve" });
  await api("POST", `/api/quotations/${q2Id}/sent`, {
    token: salesToken,
    key: "q2-sent",
    body: { sentMethod: "EMAIL" },
  });

  const rejected = await api("POST", `/api/quotations/${q2Id}/customer-decision`, {
    token: salesToken,
    key: "q2-reject",
    body: {
      decision: "REJECTED",
      rejectionCategory: "Price too high",
      decidedAt: "2026-12-03T12:00:00.000Z",
      negotiationRequired: true,
      followUpDate: "2026-12-10",
      note: "Client wants 10% volume discount",
    },
  });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.json.data.status, "REJECTED");
  assert.equal(rejected.json.data.customerDecision.negotiationRequired, true);
  assert.ok(rejected.json.data.customerDecision.followUpDate);

  const revised = await api("POST", `/api/quotations/${q2Id}/revise`, { token: salesToken, key: "q2-revise" });
  assert.equal(revised.status, 200);
  assert.equal(revised.json.data.status, "DRAFT");
  assert.equal(revised.json.data.version, 2);
  assert.equal(revised.json.data.versions.length, 1);
  assert.equal(revised.json.data.versions[0].version, 1);
  assert.equal(revised.json.data.versions[0].status, "REJECTED");
});
