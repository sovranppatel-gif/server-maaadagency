import PDFDocument from "pdfkit";

const ONES = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
  "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
  "seventeen", "eighteen", "nineteen",
];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const INDIAN_SCALES = ["", "thousand", "lakh", "crore", "arab", "kharab", "neel"];

function underThousand(value) {
  const words = [];
  if (value >= 100) {
    words.push(ONES[Math.floor(value / 100)], "hundred");
    value %= 100;
  }
  if (value >= 20) {
    words.push(TENS[Math.floor(value / 10)]);
    value %= 10;
  }
  if (value > 0) words.push(ONES[value]);
  return words.join(" ");
}

export function amountInWordsINR(paise) {
  const safePaise = Math.max(0, Math.trunc(Number(paise) || 0));
  let rupees = Math.floor(safePaise / 100);
  const paisePart = safePaise % 100;
  const groups = [];
  let scale = 0;
  while (rupees > 0) {
    const divisor = scale === 0 ? 1000 : 100;
    const group = rupees % divisor;
    if (group > 0) {
      groups.unshift([underThousand(group), INDIAN_SCALES[scale] ?? `10^${scale * 2 + 1}`].filter(Boolean).join(" "));
    }
    rupees = Math.floor(rupees / divisor);
    scale += 1;
  }
  const whole = groups.join(" ") || "zero";
  const paiseWords = paisePart ? ` and ${underThousand(paisePart)} paise` : "";
  return `Indian Rupees ${whole} rupees${paiseWords} only`;
}

function formatINR(paise) {
  const value = Number(paise || 0);
  const rupees = Math.floor(Math.abs(value) / 100);
  const cents = String(Math.abs(value) % 100).padStart(2, "0");
  return `${value < 0 ? "-" : ""}Rs. ${new Intl.NumberFormat("en-IN").format(rupees)}.${cents}`;
}

export async function generatePaymentReceiptPdf({ receipt, status, reversedAmountPaise, logoPath }) {
  const pdf = new PDFDocument({
    size: "A4",
    margin: 48,
    info: {
      Title: `${receipt.receiptNumber} - Payment Receipt`,
      Author: receipt.agencyDetails?.legalName || receipt.agencyDetails?.agencyName || "Agency",
    },
  });
  const chunks = [];
  const bufferPromise = new Promise((resolve, reject) => {
    pdf.on("data", (chunk) => chunks.push(chunk));
    pdf.on("end", () => resolve(Buffer.concat(chunks)));
    pdf.on("error", reject);
  });

  const agency = receipt.agencyDetails || {};
  const title = agency.legalName || agency.agencyName || "Agency";
  if (logoPath) pdf.image(logoPath, 48, 45, { fit: [66, 48] });
  const titleX = logoPath ? 128 : 48;
  pdf.font("Helvetica-Bold").fontSize(18).fillColor("#171717").text(title, titleX, 48, { width: 310 });
  pdf.font("Helvetica").fontSize(9).fillColor("#525252")
    .text([agency.registeredAddress, agency.gstin ? `GSTIN: ${agency.gstin}` : "", [agency.billingEmail, agency.billingPhone].filter(Boolean).join(" | ")].filter(Boolean).join("\n"), titleX, 76, { width: 310 });
  pdf.font("Helvetica-Bold").fontSize(17).fillColor("#b91c1c").text("PAYMENT RECEIPT", 370, 48, { width: 177, align: "right" });
  pdf.font("Helvetica-Bold").fontSize(10).fillColor("#171717").text(receipt.receiptNumber, 370, 73, { width: 177, align: "right" });
  pdf.font("Helvetica").fontSize(9).fillColor("#525252").text(
    `Issued: ${new Date(receipt.issuedAt).toLocaleDateString("en-IN")}\nStatus: ${status}`,
    370,
    91,
    { width: 177, align: "right" }
  );
  if (status === "REVERSED") {
    pdf.save().rotate(-24, { origin: [300, 410] }).font("Helvetica-Bold").fontSize(52)
      .fillColor("#dc2626", 0.13).text("REVERSED", 75, 390, { width: 450, align: "center" }).restore();
  } else if (status === "PARTIALLY_REVERSED") {
    pdf.save().rotate(-24, { origin: [300, 410] }).font("Helvetica-Bold").fontSize(38)
      .fillColor("#d97706", 0.14).text("PARTIALLY REVERSED", 55, 390, { width: 490, align: "center" }).restore();
  }

  pdf.moveTo(48, 140).lineTo(547, 140).strokeColor("#e5e5e5").stroke();
  pdf.font("Helvetica-Bold").fontSize(9).fillColor("#171717").text("RECEIVED FROM", 48, 158);
  pdf.font("Helvetica-Bold").fontSize(12).text(receipt.clientName, 48, 174, { width: 300 });
  pdf.font("Helvetica").fontSize(9).fillColor("#525252").text(
    [
      receipt.workCode ? `Work: ${receipt.workCode}` : "",
      receipt.invoiceNumber ? `Invoice: ${receipt.invoiceNumber}` : "",
      `Payment date: ${new Date(receipt.paymentDate).toLocaleDateString("en-IN")}`,
      `Method: ${receipt.paymentMethod}`,
      receipt.referenceId ? `Reference: ${receipt.referenceId}` : "",
      `Verified by: ${receipt.verifiedByName || "Master Admin"}`,
    ].filter(Boolean).join("\n"),
    48,
    196,
    { width: 300 }
  );

  const amountY = 310;
  pdf.roundedRect(48, amountY, 499, 82, 8).fill("#f8fafc");
  pdf.font("Helvetica").fontSize(9).fillColor("#525252").text("AMOUNT RECEIVED", 66, amountY + 16);
  pdf.font("Helvetica-Bold").fontSize(20).fillColor("#171717").text(formatINR(receipt.amountPaise), 66, amountY + 34);
  pdf.font("Helvetica").fontSize(9).fillColor("#525252").text(amountInWordsINR(receipt.amountPaise), 48, amountY + 96, { width: 499 });

  if (reversedAmountPaise > 0) {
    const netAmountPaise = Math.max(0, receipt.amountPaise - reversedAmountPaise);
    pdf.font("Helvetica-Bold").fontSize(9).fillColor("#b91c1c")
      .text(`Reversed: ${formatINR(reversedAmountPaise)}  |  Net retained: ${formatINR(netAmountPaise)}`, 48, amountY + 122, { width: 499 });
  }

  const signY = 680;
  pdf.moveTo(48, signY).lineTo(547, signY).strokeColor("#e5e5e5").stroke();
  pdf.font("Helvetica").fontSize(8).fillColor("#525252")
    .text(`Electronically generated receipt · Verified ${new Date(receipt.verifiedAt).toLocaleString("en-IN")}`, 48, signY + 12, { width: 499 });
  pdf.font("Helvetica-Bold").fontSize(9).fillColor("#171717").text(title, 48, signY + 30, { width: 499, align: "right" });

  pdf.end();
  return bufferPromise;
}
