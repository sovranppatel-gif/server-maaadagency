import fs from "node:fs/promises";
import path from "node:path";
import mongoose from "mongoose";
import { Client } from "../models/Client.js";
import { Employee } from "../models/Employee.js";
import { FileAsset } from "../models/FileAsset.js";
import { FinalBill } from "../models/FinalBill.js";
import { PaymentRecord } from "../models/PaymentRecord.js";
import { PaymentReceipt } from "../models/PaymentReceipt.js";
import { User } from "../models/User.js";
import { Work } from "../models/Work.js";
import { UPLOAD_ROOT } from "../middleware/upload.js";

const uri = process.env.PAYMENT_DEMO_MONGO_URI || "";
if (uri !== "mongodb://127.0.0.1:27099/payment_demo_06d") {
  throw new Error("PAYMENT_DEMO_MONGO_URI must target the isolated local payment_demo_06d database");
}

const ids = {
  admin: "66d000000000000000000001",
  sales: "66d000000000000000000002",
  salesProfile: "66d000000000000000000003",
  client: "66d000000000000000000004",
  proofPending: "66d000000000000000000005",
  proofRejected: "66d000000000000000000006",
};

async function ensure(model, id, fields) {
  let doc = await model.findById(id);
  if (!doc) doc = await model.create({ _id: id, ...fields });
  return doc;
}

async function ensureWork(admin, client, definition) {
  let work = await Work.findById(definition.id);
  if (!work) {
    work = await Work.create({
      _id: definition.id,
      clientId: client._id,
      clientName: client.company || client.name,
      salesEmployeeId: mongoose.Types.ObjectId.createFromHexString(ids.salesProfile),
      title: `DEMO · ${definition.name}`,
      service: "Synthetic payment demonstration",
      status: definition.status || "IN_PROGRESS",
      deadline: new Date("2027-01-30T00:00:00.000Z"),
      ...(definition.amount ? {
        manualContractAmountPaise: definition.amount,
        manualContractApprovedBy: admin._id,
        manualContractApprovedAt: new Date(),
        manualContractApprovedByName: admin.name,
      } : {}),
    });
  }
  return work;
}

async function ensurePayment(work, admin, definition) {
  let record = await PaymentRecord.findOne({ sourceKey: `phase06d-demo-payment:${work._id}` });
  if (record) return record;
  const transactions = (definition.transactions || []).map((item, index) => ({
    _id: new mongoose.Types.ObjectId(),
    entryType: item.entryType || "PAYMENT",
    paymentType: item.paymentType || "PARTIAL",
    amountPaise: item.amount,
    paymentDate: item.date || new Date(),
    paymentMethod: item.method || "UPI",
    referenceId: `DEMO-${definition.name.toUpperCase().replaceAll(" ", "-")}-${index + 1}`,
    proofName: item.proofName || "",
    proofAssetId: item.proofId,
    proofReference: item.proofId ? String(item.proofId) : "",
    notes: `Synthetic isolated demo: ${definition.name}`,
    recordedBy: item.pending ? mongoose.Types.ObjectId.createFromHexString(ids.sales) : admin._id,
    recordedByName: item.pending ? "DEMO Sales Reporter" : admin.name,
    recordedByRole: item.pending ? "EMPLOYEE" : "MASTER_ADMIN",
    verificationStatus: item.pending ? "PENDING_VERIFICATION" : item.rejected ? "REJECTED" : "VERIFIED",
    verifiedBy: item.pending ? undefined : admin._id,
    verifiedByName: item.pending ? "" : admin.name,
    verifiedAt: item.pending ? undefined : new Date(),
    rejectionReason: item.rejected ? "Synthetic demo rejection reason" : "",
    reversalOfTransactionId: undefined,
    idempotencyKey: `demo-${definition.id}-${index + 1}`,
  }));
  for (let index = 0; index < transactions.length; index += 1) {
    const source = definition.transactions[index];
    if (source.reversalOfIndex != null) {
      transactions[index].reversalOfTransactionId = transactions[source.reversalOfIndex]._id;
    }
  }
  record = await PaymentRecord.create({
    workId: work._id,
    workCode: work.code,
    clientId: work.clientId,
    clientName: work.clientName,
    salesEmployeeId: work.salesEmployeeId,
    approvedTotalPaise: definition.contract,
    paymentMilestone: definition.milestone || "DEMO · Project payment",
    amountDuePaise: definition.due,
    dueDate: definition.dueDate,
    sourceKey: `phase06d-demo-payment:${work._id}`,
    transactions,
    auditHistory: [{
      action: "DEMO_SEEDED",
      actorId: admin._id,
      actorName: admin.name,
      note: "Synthetic isolated development data",
    }],
  });
  return record;
}

async function main() {
  await mongoose.connect(uri);
  if (mongoose.connection.db.databaseName !== "payment_demo_06d") {
    throw new Error("Connected database does not match isolated payment demo database");
  }

  const admin = await ensure(User, ids.admin, {
    name: "DEMO Master Admin",
    email: "phase06d-demo-admin@example.test",
    role: "MASTER_ADMIN",
    isActive: true,
  });
  const sales = await ensure(User, ids.sales, {
    name: "DEMO Sales Reporter",
    email: "phase06d-demo-sales@example.test",
    role: "EMPLOYEE",
    isActive: true,
  });
  const salesProfile = await ensure(Employee, ids.salesProfile, {
    name: sales.name,
    email: sales.email,
    phone: "919900006001",
    role: "Sales Executive",
    department: "Sales",
    loginAccountId: sales._id,
    isActive: true,
  });
  if (!sales.employee) {
    sales.employee = salesProfile._id;
    await sales.save();
  }
  const client = await ensure(Client, ids.client, {
    name: "DEMO Synthetic Payment Client",
    company: "DEMO Synthetic Payment Client",
    phone: "919900006002",
    email: "phase06d-demo-client@example.test",
  });
  const proofBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7ZkAAAAASUVORK5CYII=",
    "base64"
  );
  const proofName = "phase06d-synthetic-payment-proof.png";
  await fs.writeFile(path.join(UPLOAD_ROOT, proofName), proofBytes);
  const proofPending = await ensure(FileAsset, ids.proofPending, {
    name: "DEMO pending payment proof.png",
    storedName: proofName,
    url: `/api/files/${ids.proofPending}/download`,
    type: "image",
    category: "Documents",
    purpose: "PAYMENT_PROOF",
    size: `${proofBytes.length} bytes`,
    bytes: proofBytes.length,
    mimeType: "image/png",
    clientId: client._id,
    clientName: client.company,
    workId: mongoose.Types.ObjectId.createFromHexString("66d000000000000000000101"),
    isPublic: false,
    uploadedBy: "DEMO Sales Reporter",
    uploadedById: sales._id,
  });
  const proofRejected = await ensure(FileAsset, ids.proofRejected, {
    name: "DEMO rejected payment proof.png",
    storedName: proofName,
    url: `/api/files/${ids.proofRejected}/download`,
    type: "image",
    category: "Documents",
    purpose: "PAYMENT_PROOF",
    size: `${proofBytes.length} bytes`,
    bytes: proofBytes.length,
    mimeType: "image/png",
    clientId: client._id,
    clientName: client.company,
    workId: mongoose.Types.ObjectId.createFromHexString("66d000000000000000000106"),
    isPublic: false,
    uploadedBy: "DEMO Sales Reporter",
    uploadedById: sales._id,
  });

  const definitions = [
    { id: "66d000000000000000000101", name: "Unpaid project", amount: 1_000_000, due: 600_000 },
    { id: "66d000000000000000000102", name: "Advance received", amount: 500_000, due: 500_000, transactions: [{ amount: 100_000, paymentType: "ADVANCE" }] },
    { id: "66d000000000000000000103", name: "Multiple partial payments", amount: 800_000, due: 800_000, transactions: [{ amount: 125_000 }, { amount: 175_000 }] },
    { id: "66d000000000000000000104", name: "Fully paid project", amount: 250_000, due: 250_000, transactions: [{ amount: 250_000, paymentType: "FINAL" }] },
    { id: "66d000000000000000000105", name: "Pending verification", amount: 400_000, due: 400_000, transactions: [{ amount: 75_000, pending: true, proofId: proofPending._id, proofName: proofPending.name }] },
    { id: "66d000000000000000000106", name: "Rejected payment", amount: 300_000, due: 300_000, transactions: [{ amount: 50_000, rejected: true, proofId: proofRejected._id, proofName: proofRejected.name }] },
    { id: "66d000000000000000000107", name: "Reversed payment", amount: 350_000, due: 350_000, transactions: [{ amount: 100_000 }, { amount: 20_000, entryType: "REVERSAL", reversalOfIndex: 0 }] },
    { id: "66d000000000000000000108", name: "Overdue installment", amount: 600_000, due: 200_000, dueDate: new Date(Date.now() - 10 * 86_400_000) },
    { id: "66d000000000000000000109", name: "Completed with outstanding payment", amount: 500_000, due: 500_000, status: "COMPLETED", transactions: [{ amount: 100_000 }] },
    { id: "66d00000000000000000010a", name: "Legacy approved bill fallback" },
    { id: "66d00000000000000000010b", name: "Contract and bill reconciliation warning", amount: 1_000_000, due: 1_000_000 },
  ];

  const works = new Map();
  for (const definition of definitions) {
    works.set(definition.name, await ensureWork(admin, client, definition));
  }
  await ensure(FinalBill, "66d000000000000000000201", {
    workId: works.get("Legacy approved bill fallback")._id,
    workCode: works.get("Legacy approved bill fallback").code,
    clientId: client._id,
    clientName: client.company,
    customerDetails: { name: client.name, company: client.company },
    status: "APPROVED",
    approvedBy: admin._id,
    approvedAt: new Date(),
    totals: { subtotalPaise: 1_200_000, discountPaise: 0, taxPaise: 0, grandTotalPaise: 1_200_000 },
  });
  await ensure(FinalBill, "66d000000000000000000202", {
    workId: works.get("Contract and bill reconciliation warning")._id,
    workCode: works.get("Contract and bill reconciliation warning").code,
    clientId: client._id,
    clientName: client.company,
    customerDetails: { name: client.name, company: client.company },
    status: "APPROVED",
    approvedBy: admin._id,
    approvedAt: new Date(),
    totals: { subtotalPaise: 1_200_000, discountPaise: 0, taxPaise: 0, grandTotalPaise: 1_200_000 },
  });

  for (let index = 0; index < definitions.length; index += 1) {
    const definition = definitions[index];
    const work = works.get(definition.name);
    if (definition.due) {
      await ensurePayment(work, admin, {
        name: definition.name,
        contract: definition.amount || 1_200_000,
        due: definition.due,
        dueDate: definition.dueDate,
        transactions: definition.transactions,
      });
    }
  }

  const demoPayments = await PaymentRecord.find({ sourceKey: /^phase06d-demo-payment:/ });
  let receiptsCreated = 0;
  for (const payment of demoPayments) {
    for (const transaction of payment.transactions) {
      if (transaction.entryType !== "PAYMENT" || transaction.verificationStatus !== "VERIFIED") continue;
      const existing = await PaymentReceipt.exists({
        paymentRecordId: payment._id,
        paymentTransactionId: transaction._id,
      });
      if (existing) continue;
      await PaymentReceipt.create({
        receiptNumber: `RCP-DEMO-${transaction._id}`,
        paymentRecordId: payment._id,
        paymentTransactionId: transaction._id,
        clientId: payment.clientId,
        clientName: payment.clientName,
        workId: payment.workId,
        workCode: payment.workCode,
        amountPaise: transaction.amountPaise,
        paymentMethod: transaction.paymentMethod,
        paymentDate: transaction.paymentDate,
        referenceId: transaction.referenceId,
        verifiedByName: transaction.verifiedByName,
        verifiedAt: transaction.verifiedAt,
        agencyDetails: { agencyName: "DEMO Billing" },
        issuedBy: admin._id,
        issuedByName: admin.name,
        issuedAt: transaction.verifiedAt || new Date(),
      });
      receiptsCreated += 1;
    }
  }

  console.log(
    `Seeded ${definitions.length} synthetic work accounts and ${receiptsCreated} receipts in ${mongoose.connection.db.databaseName}`
  );
  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error(error);
  if (mongoose.connection.readyState) await mongoose.disconnect();
  process.exitCode = 1;
});
