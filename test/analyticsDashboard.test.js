import test, { afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { dashboardSummary } from "../src/controllers/analytics.controller.js";
import { Client } from "../src/models/Client.js";
import { Conversation } from "../src/models/Conversation.js";
import { Employee } from "../src/models/Employee.js";
import { Lead } from "../src/models/Lead.js";
import { LeadFollowUp } from "../src/models/LeadFollowUp.js";
import { Message } from "../src/models/Message.js";
import { Quotation } from "../src/models/Quotation.js";
import { Work } from "../src/models/Work.js";

afterEach(() => mock.restoreAll());

test("admin dashboard API response includes model-backed operations but no Master Admin finance payload", async () => {
  mock.method(Lead, "aggregate", async () => [{
    total: [{ count: 8 }],
    byStatus: [{ _id: "New", count: 3 }, { _id: "Assigned", count: 5 }],
    requirementsCollected: [{ count: 5 }],
  }]);
  mock.method(Lead, "countDocuments", async () => 0);
  mock.method(LeadFollowUp, "aggregate", async () => []);
  mock.method(Work, "aggregate", async (pipeline) => pipeline[0].$unwind
    ? []
    : [
      { _id: "ASSIGNED", count: 2, assignedCount: 1 },
      { _id: "IN_PROGRESS", count: 3, assignedCount: 0 },
      { _id: "SUBMITTED", count: 1, assignedCount: 0 },
      { _id: "CHANGES_REQUESTED", count: 1, assignedCount: 0 },
      { _id: "COMPLETED", count: 4, assignedCount: 0 },
    ]);
  mock.method(Work, "countDocuments", async (filter) => filter["blocker.status"] ? 2 : 7);
  mock.method(Employee, "countDocuments", async () => 6);
  mock.method(Conversation, "countDocuments", async () => 9);
  mock.method(Conversation, "aggregate", async () => [{ unread: 2 }]);
  mock.method(Message, "countDocuments", async () => 4);
  mock.method(Quotation, "aggregate", async () => [{
    awaitingApproval: [{ count: 2 }],
    awaitingCustomerDecision: [{ count: 1 }],
    accepted: [{ count: 1 }],
    byStatus: [{ _id: "PENDING_APPROVAL", count: 2 }, { _id: "ACCEPTED", count: 1 }],
    total: [{ count: 3 }],
  }]);
  mock.method(Client, "countDocuments", async () => 5);

  const response = {
    body: null,
    status() { return this; },
    json(body) { this.body = body; return body; },
  };
  await dashboardSummary(
    { user: { role: "ADMIN" }, validatedQuery: { from: "2026-12-01", to: "2026-12-05" } },
    response,
    (error) => { throw error; }
  );

  const serializedData = JSON.parse(JSON.stringify(response.body.data));
  assert.equal(response.body.success, true);
  assert.equal(serializedData.business.activeClients, 5);
  assert.equal(serializedData.business.workflowStageCounts.workAssigned, 1);
  assert.equal(serializedData.business.workflowStageCounts.workSubmittedOrUnderReview, 2);
  assert.equal(serializedData.business.pendingActions.workPendingReview, 1);
  assert.equal(serializedData.business.pendingActions.activeWorkBlockers, 2);
  assert.equal(serializedData.business.workStatusCounts.length, 5);
  assert.equal("finance" in serializedData.business, false);
});
