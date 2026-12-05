import PDFDocument from "pdfkit";

function formatINR(paise) {
  const value = Number(paise || 0);
  return `Rs. ${new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value / 100)}`;
}

function writeSectionTitle(pdf, title) {
  if (pdf.y > 690) pdf.addPage();
  pdf.moveDown(0.7);
  pdf.font("Helvetica-Bold").fontSize(11).fillColor("#171717").text(title);
  pdf.moveDown(0.35);
}

export async function generateClientStatementPdf(statement) {
  const pdf = new PDFDocument({
    size: "A4",
    margin: 48,
    info: { Title: `Client statement - ${statement.client.name}`, Author: "Agency CRM" },
  });
  const chunks = [];
  const bufferPromise = new Promise((resolve, reject) => {
    pdf.on("data", (chunk) => chunks.push(chunk));
    pdf.on("end", () => resolve(Buffer.concat(chunks)));
    pdf.on("error", reject);
  });

  const { client, account } = statement;
  pdf.font("Helvetica-Bold").fontSize(19).fillColor("#171717").text("CLIENT FINANCIAL STATEMENT");
  pdf.moveDown(0.4).font("Helvetica-Bold").fontSize(12).text(client.company || client.name);
  pdf.font("Helvetica").fontSize(9).fillColor("#525252")
    .text([client.name, client.email, client.phone, `Generated: ${new Date().toLocaleDateString("en-IN")}`].filter(Boolean).join("  |  "));
  pdf.moveDown(0.8).moveTo(48, pdf.y).lineTo(547, pdf.y).strokeColor("#e5e5e5").stroke();

  writeSectionTitle(pdf, "Account summary");
  const summaryRows = [
    ["Contract value", formatINR(account.totalContractValuePaise)],
    ["Invoices billed", formatINR(account.totalBilledPaise)],
    ["Verified received", formatINR(account.verifiedReceivedPaise)],
    ["Pending verification", formatINR(account.pendingVerificationPaise)],
    ["Outstanding", formatINR(account.outstandingBalancePaise)],
    ["Overdue scheduled dues", formatINR(account.overdueAmountPaise)],
    ["Open promises (not counted as payments)", formatINR(account.openPromiseAmountPaise)],
  ];
  for (const [label, value] of summaryRows) {
    pdf.font("Helvetica").fontSize(9).fillColor("#404040").text(label, 48, pdf.y, { continued: true, width: 320 });
    pdf.font("Helvetica-Bold").text(value, { align: "right" });
    pdf.moveDown(0.3);
  }

  writeSectionTitle(pdf, "Invoices");
  if (statement.invoices.length === 0) pdf.font("Helvetica").fontSize(9).fillColor("#737373").text("No invoices recorded.");
  for (const invoice of statement.invoices) {
    if (pdf.y > 720) pdf.addPage();
    pdf.font("Helvetica-Bold").fontSize(9).fillColor("#171717")
      .text(`${invoice.invoiceNumber || invoice.code} · ${invoice.workCode} · ${invoice.status}`);
    pdf.font("Helvetica").fontSize(8).fillColor("#525252")
      .text(`Issue date: ${invoice.issueDate ? new Date(invoice.issueDate).toLocaleDateString("en-IN") : "—"}  |  Total: ${formatINR(invoice.totalPaise)}  |  Outstanding: ${formatINR(invoice.outstandingBalancePaise)}`);
    pdf.moveDown(0.45);
  }

  writeSectionTitle(pdf, "Payment history");
  const transactions = statement.payments.flatMap((payment) =>
    (payment.transactions || []).map((transaction) => ({ payment, transaction }))
  ).sort((a, b) => new Date(b.transaction.paymentDate || 0).getTime() - new Date(a.transaction.paymentDate || 0).getTime());
  if (transactions.length === 0) pdf.font("Helvetica").fontSize(9).fillColor("#737373").text("No payment transactions recorded.");
  for (const { payment, transaction } of transactions) {
    if (pdf.y > 720) pdf.addPage();
    const sign = transaction.entryType === "REVERSAL" ? "−" : "";
    pdf.font("Helvetica-Bold").fontSize(9).fillColor("#171717")
      .text(`${payment.code} · ${payment.workCode || "Account"} · ${transaction.paymentMethod || ""}`, { continued: true });
    pdf.font("Helvetica-Bold").fillColor(transaction.entryType === "REVERSAL" ? "#b91c1c" : "#171717")
      .text(`${sign}${formatINR(transaction.amountPaise)}`, { align: "right" });
    pdf.font("Helvetica").fontSize(8).fillColor("#525252")
      .text(`${transaction.paymentDate ? new Date(transaction.paymentDate).toLocaleDateString("en-IN") : "—"}  |  ${transaction.referenceId || "No reference"}  |  ${transaction.verificationStatus || ""}`);
    pdf.moveDown(0.4);
  }

  writeSectionTitle(pdf, "Payment promises");
  if (statement.promises.length === 0) pdf.font("Helvetica").fontSize(9).fillColor("#737373").text("No payment promises recorded.");
  for (const promise of statement.promises) {
    if (pdf.y > 720) pdf.addPage();
    const remaining = Math.max(0, Number(promise.promisedAmountPaise || 0) - Number(promise.fulfilledAmountPaise || 0));
    pdf.font("Helvetica-Bold").fontSize(9).fillColor("#171717")
      .text(`${promise.code} · ${promise.workCode} · ${promise.status}`);
    pdf.font("Helvetica").fontSize(8).fillColor("#525252")
      .text(`Promised: ${formatINR(promise.promisedAmountPaise)}  |  Remaining: ${formatINR(remaining)}  |  Date: ${new Date(promise.promisedDate).toLocaleDateString("en-IN")}`);
    pdf.moveDown(0.4);
  }

  pdf.end();
  return bufferPromise;
}
