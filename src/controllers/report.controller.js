import { generateReportExport } from "../services/reportExport.service.js";
import { asyncHandler } from "../utils/asyncHandler.js";

export const downloadReport = asyncHandler(async (req, res) => {
  const report = await generateReportExport({
    reportType: req.params.reportType,
    query: req.validatedQuery ?? req.query,
  });
  const filename = `maaad-crm-${req.params.reportType}-${new Date().toISOString().slice(0, 10)}.${report.extension}`;
  res.set({
    "Content-Type": report.contentType,
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Report-Row-Count": String(report.count),
  });
  return res.send(report.buffer);
});
