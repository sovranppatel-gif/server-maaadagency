import fs from "node:fs";
import PDFDocument from "pdfkit";

function formatINR(paise) {
  const safe = Number(paise || 0);
  const sign = safe < 0 ? "-" : "";
  const abs = Math.abs(safe);
  const rupees = Math.floor(abs / 100);
  const cents = String(abs % 100).padStart(2, "0");
  return `${sign}Rs. ${new Intl.NumberFormat("en-IN").format(rupees)}.${cents}`;
}

export async function generateFinalBillPdf({ bill, snapshot, logoPath }) {
  const doc = snapshot || bill;
  const isTaxInvoice = Number(doc.totals?.taxPaise || 0) > 0 && Boolean(doc.agencyDetails?.gstin);
  const docTitle = isTaxInvoice ? "TAX INVOICE" : "FINAL BILL / INVOICE";
  const displayNumber = doc.invoiceNumber || bill.invoiceNumber || bill.code;

  const pdf = new PDFDocument({
    size: "A4",
    margin: 48,
    info: {
      Title: `${displayNumber} - ${bill.clientName}`,
      Author: doc.agencyDetails?.legalName || doc.agencyDetails?.agencyName || "Maa Ad Agency",
    },
  });

  const chunks = [];
  const bufferPromise = new Promise((resolve, reject) => {
    pdf.on("data", (chunk) => chunks.push(chunk));
    pdf.on("end", () => resolve(Buffer.concat(chunks)));
    pdf.on("error", reject);
  });

  // Agency Header
  if (logoPath && fs.existsSync(logoPath)) {
    pdf.image(logoPath, 48, 42, { fit: [68, 46] });
  }
  const agencyTitle = doc.agencyDetails?.legalName || doc.agencyDetails?.agencyName || "Maa Ad Agency";
  pdf.font("Helvetica-Bold").fontSize(17).fillColor("#171717").text(agencyTitle, 130, 44, { width: 250 });
  pdf.font("Helvetica").fontSize(8.5).fillColor("#525252");
  const agencyMeta = [
    doc.agencyDetails?.registeredAddress,
    doc.agencyDetails?.gstin ? `GSTIN: ${doc.agencyDetails.gstin}${doc.agencyDetails.stateCode ? ` (State ${doc.agencyDetails.stateCode})` : ""}` : "",
    [doc.agencyDetails?.billingEmail, doc.agencyDetails?.billingPhone].filter(Boolean).join("  |  "),
  ].filter(Boolean);
  if (agencyMeta.length > 0) {
    pdf.text(agencyMeta.join("\n"), 130, 66, { width: 250 });
  }

  // Invoice header metadata
  pdf.font("Helvetica-Bold").fontSize(16).fillColor("#b91c1c").text(docTitle, 370, 44, { width: 177, align: "right" });
  pdf.font("Helvetica-Bold").fontSize(10.5).fillColor("#171717").text(displayNumber, 370, 66, { width: 177, align: "right" });
  pdf.font("Helvetica").fontSize(8.5).fillColor("#525252");
  const issueLabel = doc.issueDate ? new Date(doc.issueDate).toLocaleDateString("en-IN") : new Date().toLocaleDateString("en-IN");
  pdf.text(
    [
      `Issue Date: ${issueLabel}`,
      `Work Ref: ${bill.workCode || String(bill.workId)}`,
      bill.quotationNumber ? `Quote Ref: ${bill.quotationNumber}${bill.quotationVersion ? ` v${bill.quotationVersion}` : ""}` : "",
      `Status: ${doc.status}${bill.verifiedPaidPaise >= doc.totals?.grandTotalPaise && bill.outstandingBalancePaise === 0 ? " (FULLY PAID)" : ""}`,
    ]
      .filter(Boolean)
      .join("\n"),
    370,
    82,
    { width: 177, align: "right" }
  );

  pdf.moveTo(48, 132).lineTo(547, 132).strokeColor("#e5e5e5").stroke();

  // Customer Billing Block
  pdf.font("Helvetica-Bold").fontSize(9.5).fillColor("#171717").text("BILL TO", 48, 146);
  pdf.font("Helvetica-Bold").fontSize(11).text(doc.customerDetails?.company || doc.customerDetails?.name || bill.clientName, 48, 161, { width: 290 });
  pdf.font("Helvetica").fontSize(8.5).fillColor("#525252");
  const custLines = [
    doc.customerDetails?.name && doc.customerDetails?.company && doc.customerDetails.name !== doc.customerDetails.company
      ? `Attn: ${doc.customerDetails.name}`
      : "",
    doc.customerDetails?.billingAddress,
    doc.customerDetails?.gstin ? `Customer GSTIN: ${doc.customerDetails.gstin}` : "",
    [doc.customerDetails?.phone, doc.customerDetails?.email].filter(Boolean).join("  |  "),
  ].filter(Boolean);
  if (custLines.length > 0) {
    pdf.text(custLines.join("\n"), 48, 177, { width: 290 });
  }

  if (doc.servicePeriod) {
    pdf.font("Helvetica-Bold").fontSize(8.5).fillColor("#404040").text("SERVICE PERIOD", 370, 146, { width: 177, align: "right" });
    pdf.font("Helvetica").fontSize(8.5).fillColor("#525252").text(doc.servicePeriod, 370, 161, { width: 177, align: "right" });
  }

  let y = 240;
  const columns = [
    { title: "SERVICE / ITEM", x: 48, width: 185, align: "left" },
    { title: "QTY", x: 236, width: 44, align: "right" },
    { title: "RATE", x: 284, width: 64, align: "right" },
    { title: "DISC.", x: 352, width: 48, align: "right" },
    { title: "TAX", x: 404, width: 52, align: "right" },
    { title: "TOTAL", x: 460, width: 87, align: "right" },
  ];

  const drawHeader = () => {
    pdf.rect(48, y, 499, 22).fill("#f3f4f6");
    pdf.font("Helvetica-Bold").fontSize(7).fillColor("#404040");
    for (const col of columns) {
      pdf.text(col.title, col.x + 2, y + 7, { width: col.width - 4, align: col.align, lineBreak: false });
    }
    y += 28;
  };
  drawHeader();

  for (const item of doc.lineItems || []) {
    const label = [item.serviceName, item.description].filter(Boolean).join("\n");
    const h = Math.max(26, pdf.heightOfString(label, { width: columns[0].width - 8, font: "Helvetica", fontSize: 8 }) + 10);
    if (y + h > 720) {
      pdf.addPage();
      y = 48;
      drawHeader();
    }
    pdf.font("Helvetica").fontSize(8).fillColor("#262626");
    pdf.text(label, columns[0].x + 4, y + 5, { width: columns[0].width - 8 });
    pdf.text(`${(item.quantityMilli / 1000).toFixed(3).replace(/\.?0+$/, "")} ${item.unit || ""}`, columns[1].x, y + 6, { width: columns[1].width, align: "right" });
    pdf.text(formatINR(item.unitRatePaise), columns[2].x, y + 6, { width: columns[2].width, align: "right" });
    pdf.text(formatINR(item.discountPaise), columns[3].x, y + 6, { width: columns[3].width, align: "right" });
    pdf.text(formatINR(item.taxPaise), columns[4].x, y + 6, { width: columns[4].width, align: "right" });
    pdf.font("Helvetica-Bold").text(formatINR(item.totalPaise), columns[5].x, y + 6, { width: columns[5].width, align: "right" });
    y += h;
    pdf.moveTo(48, y).lineTo(547, y).strokeColor("#e5e5e5").stroke();
  }

  y += 16;
  if (y > 620) {
    pdf.addPage();
    y = 48;
  }

  // Summary Totals & Payments
  const summaryRows = [
    ["Subtotal", formatINR(doc.totals?.subtotalPaise)],
    ["Discount", `- ${formatINR(doc.totals?.discountPaise)}`],
  ];
  if (doc.taxMode === "CGST_SGST" && Number(doc.totals?.taxPaise || 0) > 0) {
    summaryRows.push(["CGST", formatINR(doc.totals?.cgstPaise)]);
    summaryRows.push(["SGST", formatINR(doc.totals?.sgstPaise)]);
  } else if (doc.taxMode === "IGST" && Number(doc.totals?.taxPaise || 0) > 0) {
    summaryRows.push(["IGST", formatINR(doc.totals?.igstPaise)]);
  } else if (Number(doc.totals?.taxPaise || 0) > 0) {
    summaryRows.push(["Tax Total", formatINR(doc.totals?.taxPaise)]);
  }
  summaryRows.push(["Invoice Grand Total", formatINR(doc.totals?.grandTotalPaise)]);
  const creditNotesPaise = (bill.creditNotes || []).reduce((total, note) => total + Number(note.amountPaise || 0), 0);
  if (creditNotesPaise > 0) summaryRows.push(["Credit Notes Issued", `- ${formatINR(creditNotesPaise)}`]);
  summaryRows.push(["Verified Payments Received", `- ${formatINR(bill.verifiedPaidPaise)}`]);
  summaryRows.push(["Balance Outstanding", formatINR(bill.outstandingBalancePaise)]);

  for (const [idx, [k, v]] of summaryRows.entries()) {
    const isStrong = idx >= summaryRows.length - 3;
    pdf.font(isStrong ? "Helvetica-Bold" : "Helvetica").fontSize(isStrong ? 9.5 : 8.5).fillColor(idx === summaryRows.length - 1 ? "#b91c1c" : "#171717");
    pdf.text(k, 310, y, { width: 130, align: "left" });
    pdf.text(v, 442, y, { width: 105, align: "right" });
    y += isStrong ? 16 : 14;
  }

  const refs = bill.paymentReferences || doc.paymentReferences || [];
  if (refs.length > 0) {
    y += 12;
    if (y > 700) {
      pdf.addPage();
      y = 48;
    }
    pdf.font("Helvetica-Bold").fontSize(9).fillColor("#171717").text("VERIFIED PAYMENT REFERENCES", 48, y);
    y += 14;
    pdf.font("Helvetica").fontSize(8).fillColor("#404040");
    for (const r of refs.slice(0, 12)) {
      const dt = r.paymentDate ? new Date(r.paymentDate).toLocaleDateString("en-IN") : "";
      pdf.text(`${r.paymentCode || "PMT"} · ${r.method || ""} · ${r.referenceId || "Recorded"} · ${formatINR(r.amountPaise)}${dt ? ` (${dt})` : ""}`, 48, y, { width: 499 });
      y += 12;
    }
  }

  if (doc.paymentTerms) {
    y += 10;
    if (y > 700) {
      pdf.addPage();
      y = 48;
    }
    pdf.font("Helvetica-Bold").fontSize(9).fillColor("#171717").text("PAYMENT TERMS & NOTES", 48, y);
    y += 13;
    pdf.font("Helvetica").fontSize(8).fillColor("#525252").text(doc.paymentTerms, 48, y, { width: 499 });
    y = pdf.y + 10;
  }

  y = Math.max(y + 18, 720);
  if (y > 760) {
    pdf.addPage();
    y = 700;
  }
  pdf.moveTo(48, y).lineTo(547, y).strokeColor("#e5e5e5").stroke();
  pdf.font("Helvetica").fontSize(8).fillColor("#525252");
  const authText = doc.approvedByName
    ? `Authorized & Approved by ${doc.approvedByName}${doc.approvedAt ? ` on ${new Date(doc.approvedAt).toLocaleDateString("en-IN")}` : ""}`
    : "Authorized Signatory — MAAAD Agency";
  pdf.text(authText, 48, y + 10, { width: 320 });
  pdf.font("Helvetica-Bold").text(agencyTitle, 380, y + 10, { width: 167, align: "right" });

  pdf.end();
  return bufferPromise;
}
