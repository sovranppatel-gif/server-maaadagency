import { getClientFinance, listClientFinances, listFinanceReminders } from "../services/clientFinance.service.js";
import { generateClientStatementPdf } from "../services/clientStatementPdf.service.js";
import { formatIstDisplay, toCsvCell } from "../utils/spreadsheetSafety.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { buildMeta } from "../utils/query.js";
import { q } from "../middleware/validate.js";

export const listClientFinanceAccounts = asyncHandler(async (req, res) => {
  const result = await listClientFinances(q(req), req.user);
  return sendSuccess(res, { items: result.items, summary: result.summary }, {
    meta: buildMeta({ page: result.meta.page, limit: result.meta.limit, total: result.meta.total }),
  });
});

export const getClientFinanceAccount = asyncHandler(async (req, res) => {
  return sendSuccess(res, await getClientFinance(req.params.clientId, req.user));
});

export const getFinanceReminders = asyncHandler(async (req, res) => {
  return sendSuccess(res, await listFinanceReminders(req.user));
});

export const downloadClientStatement = asyncHandler(async (req, res) => {
  const statement = await getClientFinance(req.params.clientId, req.user);
  const safeName = String(statement.client.company || statement.client.name || "client")
    .replace(/[^a-z0-9-]+/gi, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase() || "client";
  if (q(req).format === "pdf") {
    const pdf = await generateClientStatementPdf(statement);
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${safeName}-statement.pdf"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    });
    return res.send(pdf);
  }

  const rows = [["Record Type", "Date (IST)", "Reference", "Work", "Description", "Amount (paise)", "Status"]];
  for (const invoice of statement.invoices) {
    rows.push([
      "INVOICE",
      formatIstDisplay(invoice.issueDate),
      invoice.invoiceNumber || invoice.code,
      invoice.workCode,
      "Invoice total",
      invoice.totalPaise,
      invoice.status,
    ]);
    for (const creditNote of invoice.creditNotes || []) {
      rows.push([
        "CREDIT_NOTE",
        formatIstDisplay(creditNote.issuedAt),
        creditNote.noteNumber,
        invoice.workCode,
        creditNote.reason,
        -Number(creditNote.amountPaise || 0),
        "ISSUED",
      ]);
    }
  }
  for (const payment of statement.payments) {
    const transactions = payment.transactions || [];
    if (transactions.length === 0 && payment.amountReceivedPaise > 0) {
      rows.push([
        "PAYMENT",
        "",
        payment.code,
        payment.workCode,
        payment.milestone,
        payment.amountReceivedPaise,
        "VERIFIED",
      ]);
    }
    for (const transaction of transactions) {
      rows.push([
        transaction.entryType === "REVERSAL" ? "REVERSAL" : "PAYMENT",
        formatIstDisplay(transaction.paymentDate),
        transaction.referenceId || payment.code,
        payment.workCode,
        payment.milestone,
        transaction.entryType === "REVERSAL" ? -Number(transaction.amountPaise || 0) : transaction.amountPaise,
        transaction.verificationStatus,
      ]);
    }
  }
  for (const promise of statement.promises) {
    rows.push([
      "PROMISE",
      formatIstDisplay(promise.promisedDate),
      promise.code,
      promise.workCode,
      promise.customerStatement,
      promise.promisedAmountPaise,
      promise.status,
    ]);
  }
  const csv = `\uFEFF${rows.map((row) => row.map((cell) => toCsvCell(cell)).join(",")).join("\r\n")}`;
  res.set({
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${safeName}-statement.csv"`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  return res.send(Buffer.from(csv, "utf8"));
});
