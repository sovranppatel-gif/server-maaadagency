import ExcelJS from "exceljs";
import { Employee } from "../models/Employee.js";
import { FinalBill } from "../models/FinalBill.js";
import { Lead } from "../models/Lead.js";
import { PaymentPromise } from "../models/PaymentPromise.js";
import { PaymentRecord } from "../models/PaymentRecord.js";
import { Quotation } from "../models/Quotation.js";
import { Work } from "../models/Work.js";
import { listClientFinances } from "./clientFinance.service.js";
import { calculatePaymentRecordAmounts } from "./financialCalculation.service.js";
import { escapeSpreadsheetCell, formatIstDisplay, safeSheetName, toCsvCell } from "../utils/spreadsheetSafety.js";
import { escapeRegex } from "../utils/query.js";

export const REPORT_MAX_ROWS = 10_000;

function dateFilter(field, query) {
  const range = {};
  if (query.from) range.$gte = new Date(`${query.from}T00:00:00.000Z`);
  if (query.to) range.$lte = new Date(`${query.to}T23:59:59.999Z`);
  return Object.keys(range).length ? { [field]: range } : {};
}

function searchRegex(query) {
  return query.search ? new RegExp(escapeRegex(query.search), "i") : null;
}

function amountRupees(paise) {
  return Number(paise || 0) / 100;
}

function table(headers, rows, name) {
  return { headers, rows: rows.slice(0, REPORT_MAX_ROWS), name };
}

async function loadReport(reportType, query) {
  const search = searchRegex(query);
  const clientFilter = query.clientId ? { clientId: query.clientId } : {};
  const statusFilter = query.status ? { status: query.status } : {};
  if (reportType === "leads") {
    const filter = {
      ...dateFilter("createdAt", query),
      ...statusFilter,
      ...clientFilter,
      ...(search ? { $or: [{ code: search }, { clientName: search }, { phone: search }, { email: search }, { service: search }, { source: search }] } : {}),
    };
    const items = await Lead.find(filter).select("code clientName contactPersonName phone email service source status priority assignedEmployeeId createdAt budget").sort({ createdAt: -1 }).limit(REPORT_MAX_ROWS).lean();
    const employees = await Employee.find({ _id: { $in: items.map((item) => item.assignedEmployeeId).filter(Boolean) } }).select("name").lean();
    const employeeById = new Map(employees.map((employee) => [String(employee._id), employee.name]));
    return table(
      ["Lead ID", "Client", "Contact", "Phone", "Email", "Service", "Source", "Status", "Priority", "Assigned employee", "Created (IST)", "Budget"],
      items.map((item) => [item.code, item.clientName, item.contactPersonName, item.phone, item.email, item.service, item.source, item.status, item.priority, employeeById.get(String(item.assignedEmployeeId || "")) || "Unassigned", formatIstDisplay(item.createdAt), item.budget]),
      "Leads"
    );
  }
  if (reportType === "quotations") {
    const filter = {
      ...dateFilter("createdAt", query),
      ...statusFilter,
      ...clientFilter,
      ...(search ? { $or: [{ quotationNumber: search }, { "clientDetails.name": search }, { "clientDetails.company": search }, { "clientDetails.email": search }] } : {}),
    };
    const items = await Quotation.find(filter).select("quotationNumber version status customerDecisionStatus clientDetails.clientName clientDetails.name clientDetails.company clientDetails.email totals.grandTotalPaise createdAt expiryDate").sort({ createdAt: -1 }).limit(REPORT_MAX_ROWS).lean();
    return table(
      ["Quotation", "Version", "Client", "Company", "Status", "Customer decision", "Total (₹)", "Created (IST)", "Expiry"],
      items.map((item) => [item.quotationNumber, item.version, item.clientDetails?.company || item.clientDetails?.name, item.clientDetails?.company, item.status, item.customerDecisionStatus, amountRupees(item.totals?.grandTotalPaise), formatIstDisplay(item.createdAt), formatIstDisplay(item.expiryDate)]),
      "Quotations"
    );
  }
  if (reportType === "work") {
    const filter = {
      ...dateFilter("createdAt", query),
      ...statusFilter,
      ...clientFilter,
      ...(query.employeeId ? { employeeId: query.employeeId } : {}),
      ...(search ? { $or: [{ code: search }, { clientName: search }, { title: search }, { service: search }] } : {}),
    };
    const items = await Work.find(filter).select("code clientName title service status employeeId salesEmployeeId deadline createdAt completedAt progress").sort({ createdAt: -1 }).limit(REPORT_MAX_ROWS).lean();
    const employeeIds = [...new Set(items.flatMap((item) => [item.employeeId, item.salesEmployeeId]).filter(Boolean).map(String))];
    const employees = await Employee.find({ _id: { $in: employeeIds } }).select("name").lean();
    const employeeById = new Map(employees.map((employee) => [String(employee._id), employee.name]));
    return table(
      ["Work ID", "Client", "Title", "Service", "Status", "Execution employee", "Sales employee", "Progress (%)", "Created (IST)", "Completed (IST)", "Deadline (IST)"],
      items.map((item) => [item.code, item.clientName, item.title, item.service, item.status, employeeById.get(String(item.employeeId || "")) || "", employeeById.get(String(item.salesEmployeeId || "")) || "", item.progress, formatIstDisplay(item.createdAt), formatIstDisplay(item.completedAt), formatIstDisplay(item.deadline)]),
      "Work"
    );
  }
  if (reportType === "payments") {
    const filter = {
      status: { $ne: "CANCELLED" },
      ...clientFilter,
      ...(search ? { $or: [{ code: search }, { clientName: search }, { workCode: search }, { "transactions.referenceId": search }] } : {}),
    };
    const records = await PaymentRecord.find(filter).sort({ createdAt: -1 }).limit(REPORT_MAX_ROWS).lean();
    const rows = [];
    for (const record of records) {
      const amounts = calculatePaymentRecordAmounts(record);
      if ((!record.transactions || record.transactions.length === 0) && amounts.legacyVerifiedPaise > 0) {
        const date = record.paymentDate;
        if ((!query.from || date >= new Date(`${query.from}T00:00:00.000Z`)) && (!query.to || date <= new Date(`${query.to}T23:59:59.999Z`))) {
          rows.push([record.code, record.clientName, record.workCode, record.paymentMilestone, "LEGACY", formatIstDisplay(date), amountRupees(amounts.legacyVerifiedPaise), "VERIFIED", record.referenceId]);
        }
      }
      for (const transaction of record.transactions || []) {
        if (query.status && transaction.verificationStatus !== query.status) continue;
        const date = transaction.paymentDate;
        if (query.from && (!date || date < new Date(`${query.from}T00:00:00.000Z`))) continue;
        if (query.to && (!date || date > new Date(`${query.to}T23:59:59.999Z`))) continue;
        const signedAmount = transaction.entryType === "REVERSAL" ? -Number(transaction.amountPaise || 0) : Number(transaction.amountPaise || 0);
        rows.push([record.code, record.clientName, record.workCode, record.paymentMilestone, transaction.entryType, formatIstDisplay(date), amountRupees(signedAmount), transaction.verificationStatus, transaction.referenceId]);
      }
    }
    return table(
      ["Payment record", "Client", "Work", "Milestone", "Entry type", "Date (IST)", "Amount (₹)", "Verification", "Reference"],
      rows,
      "Payments"
    );
  }
  if (reportType === "promises") {
    const filter = {
      ...dateFilter("promisedDate", query),
      ...statusFilter,
      ...clientFilter,
      ...(search ? { $or: [{ code: search }, { clientName: search }, { workCode: search }, { customerStatement: search }] } : {}),
    };
    const items = await PaymentPromise.find(filter).sort({ promisedDate: 1 }).limit(REPORT_MAX_ROWS).lean();
    return table(
      ["Promise", "Client", "Work", "Promised date (IST)", "Next follow-up (IST)", "Amount (₹)", "Fulfilled (₹)", "Remaining (₹)", "Status", "Customer statement", "Recorded by"],
      items.map((item) => [item.code, item.clientName, item.workCode, formatIstDisplay(item.promisedDate), formatIstDisplay(item.nextFollowUpDate), amountRupees(item.promisedAmountPaise), amountRupees(item.fulfilledAmountPaise), amountRupees(Math.max(0, item.promisedAmountPaise - item.fulfilledAmountPaise)), item.status, item.customerStatement, item.recordedByName]),
      "Promises"
    );
  }
  if (reportType === "invoices") {
    const filter = {
      ...dateFilter("issueDate", query),
      ...statusFilter,
      ...clientFilter,
      ...(search ? { $or: [{ code: search }, { invoiceNumber: search }, { clientName: search }, { workCode: search }] } : {}),
    };
    const items = await FinalBill.find(filter).sort({ issueDate: -1 }).limit(REPORT_MAX_ROWS).lean();
    return table(
      ["Bill ID", "Invoice number", "Client", "Work", "Issue date (IST)", "Status", "Subtotal (₹)", "Tax (₹)", "Total (₹)", "Credits (₹)", "Verified received (₹)", "Outstanding (₹)"],
      items.map((item) => [item.code, item.invoiceNumber, item.clientName, item.workCode, formatIstDisplay(item.issueDate), item.status, amountRupees(item.totals?.subtotalPaise), amountRupees(item.totals?.taxPaise), amountRupees(item.totals?.grandTotalPaise), amountRupees((item.creditNotes || []).reduce((sum, note) => sum + Number(note.amountPaise || 0), 0)), amountRupees(item.verifiedPaidPaise), amountRupees(item.outstandingBalancePaise)]),
      "Invoices"
    );
  }
  if (reportType === "client-balances") {
    const result = await listClientFinances({
      page: 1,
      limit: REPORT_MAX_ROWS,
      search: query.search,
      status: query.status,
      sort: "outstanding-desc",
    }, { role: "MASTER_ADMIN" });
    return table(
      ["Client", "Company", "Email", "Phone", "Work orders", "Contract value (₹)", "Billed (₹)", "Verified received (₹)", "Pending verification (₹)", "Outstanding (₹)", "Overdue (₹)", "Open promises", "Risk status"],
      result.items.map((item) => [item.clientName, item.company, item.email, item.phone, item.worksCount, amountRupees(item.totalContractValuePaise), amountRupees(item.totalBilledPaise), amountRupees(item.verifiedReceivedPaise), amountRupees(item.pendingVerificationPaise), amountRupees(item.outstandingBalancePaise), amountRupees(item.overdueAmountPaise), item.openPromiseCount, item.riskStatus]),
      "Client balances"
    );
  }
  if (reportType === "employee-performance") {
    const filter = {
      employeeId: { $ne: null },
      ...dateFilter("completedAt", query),
      ...(query.employeeId ? { employeeId: query.employeeId } : {}),
      ...(statusFilter.status ? { status: statusFilter.status } : { status: { $in: ["COMPLETED", "APPROVED"] } }),
    };
    const items = await Work.find(filter).select("employeeId status createdAt completedAt").limit(REPORT_MAX_ROWS).lean();
    const employeeIds = [...new Set(items.map((item) => String(item.employeeId)))];
    const employees = await Employee.find({ _id: { $in: employeeIds } }).select("name department").lean();
    const employeeById = new Map(employees.map((employee) => [String(employee._id), employee]));
    const grouped = new Map();
    for (const item of items) {
      const key = String(item.employeeId);
      const row = grouped.get(key) || { employee: employeeById.get(key), completed: 0, totalDays: 0 };
      row.completed += item.status === "COMPLETED" ? 1 : 0;
      row.totalDays += item.completedAt && item.createdAt ? Math.max(0, (new Date(item.completedAt) - new Date(item.createdAt)) / 86_400_000) : 0;
      grouped.set(key, row);
    }
    const rows = [...grouped.values()].filter((row) =>
      !search || search.test(String(row.employee?.name || ""))
    ).map((row) => [row.employee?.name, row.employee?.department, row.completed, row.totalDays ? Number((row.totalDays / Math.max(1, row.completed)).toFixed(1)) : 0]);
    return table(["Employee", "Department", "Completed work orders", "Average completion days"], rows, "Employee performance");
  }
  throw new Error(`Unsupported report type: ${reportType}`);
}

export async function generateReportExport({ reportType, query }) {
  const report = await loadReport(reportType, query);
  if (query.format === "xlsx") {
    const workbook = new ExcelJS.Workbook();
    const usedNames = new Set();
    const sheet = workbook.addWorksheet(safeSheetName(report.name, usedNames));
    sheet.columns = report.headers.map((header, index) => ({ header, key: String(index), width: Math.min(42, Math.max(14, header.length + 2)) }));
    sheet.getRow(1).font = { bold: true };
    for (const row of report.rows) {
      const safeRow = {};
      row.forEach((value, index) => {
        safeRow[String(index)] = typeof value === "number" ? value : escapeSpreadsheetCell(value);
      });
      sheet.addRow(safeRow);
    }
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    return {
      buffer,
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      extension: "xlsx",
      count: report.rows.length,
    };
  }

  const lines = [
    report.headers.map((cell) => toCsvCell(cell)).join(","),
    ...report.rows.map((row) => row.map((cell) => toCsvCell(cell)).join(",")),
  ];
  return {
    buffer: Buffer.from(`\uFEFF${lines.join("\r\n")}`, "utf8"),
    contentType: "text/csv; charset=utf-8",
    extension: "csv",
    count: report.rows.length,
  };
}
