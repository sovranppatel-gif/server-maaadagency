import { z } from "zod";
import {
  AVAILABILITY,
  CALL_RESPONSES,
  CONVERSATION_STATUSES,
  CREATION_SOURCES,
  EMPLOYEE_DEPARTMENTS,
  EMPLOYMENT_TYPES,
  FILE_CATEGORIES,
  LEAD_QUALITIES,
  LEAD_SOURCES,
  LEAD_STATUSES,
  NOTIFICATION_CATEGORIES,
  PRIORITIES,
  PROJECT_STATUSES,
  VISIT_LOCATION_TYPES,
  VISIT_OUTCOMES,
  VISIT_STATUSES,
  VISIT_TYPES,
  WORK_STATUSES,
} from "../models/common.js";
import { normaliseCallResponse } from "../utils/crmMappings.js";
import { FOLLOW_UP_COMMUNICATION_TYPES, FOLLOW_UP_INTEREST_LEVELS } from "../models/LeadFollowUp.js";
import { CUSTOMER_DECISION_EVIDENCE_TYPES, QUOTATION_STATUSES } from "../models/Quotation.js";
import { EMAIL_TEMPLATE_KEYS } from "../models/EmailTemplate.js";
import { PAYMENT_METHODS, PAYMENT_STATUSES } from "../models/PaymentRecord.js";

const objectIdish = z.string().min(1);
const optionalDate = z.union([z.string(), z.date()]).optional();
const phoneInput = z
  .string()
  .trim()
  .min(6, "A valid phone number is required")
  .max(30, "Phone number is too long")
  .refine((value) => value.replace(/\D/g, "").length >= 6, "A valid phone number is required");
const optionalPhoneInput = z.union([phoneInput, z.literal("")]).optional();

export const paginationQuery = z.object({
  page: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().positive().max(100).optional(),
  sort: z.string().optional(),
  search: z.string().trim().optional(),
});

export const idParam = z.object({ id: z.string().min(1) });

/* Auth ------------------------------------------------------------------- */
export const authSchemas = {
  login: z.object({
    email: z.string().email("A valid email is required"),
    password: z.string().min(1, "Password is required"),
  }),
  register: z.object({
    name: z.string().min(2),
    email: z.string().email(),
    password: z.string().min(8, "Password must be at least 8 characters"),
    role: z.literal("ADMIN").default("ADMIN"),
  }),
  employeeSetup: z.object({
    token: z.string().min(32).max(128).regex(/^[A-Za-z0-9_-]+$/),
    password: z.string().min(12, "Password must be at least 12 characters").max(128),
  }),
  changePassword: z.object({
    currentPassword: z.string().min(1),
    newPassword: z.string().min(8, "Password must be at least 8 characters"),
  }),
  forgotPasswordRequest: z.object({
    email: z.string().trim().email("A valid email is required").max(254),
  }),
  forgotPasswordVerify: z.object({
    email: z.string().trim().email("A valid email is required").max(254),
    otp: z.string().trim().regex(/^\d{6}$/, "OTP must be 6 digits"),
  }),
  forgotPasswordReset: z.object({
    email: z.string().trim().email("A valid email is required").max(254),
    resetToken: z.string().trim().min(32).max(200),
    newPassword: z
      .string()
      .min(12, "Password must be at least 12 characters")
      .max(128, "Password cannot exceed 128 characters"),
  }),
};

/* Leads ------------------------------------------------------------------ */
export const leadSchemas = {
  list: paginationQuery.extend({
    status: z.enum([...LEAD_STATUSES, "All"]).optional(),
    priority: z.enum([...PRIORITIES, "All"]).optional(),
    quality: z.enum([...LEAD_QUALITIES, "UNCLASSIFIED", "All"]).optional(),
    source: z.enum([...LEAD_SOURCES, "All"]).optional(),
    creationSource: z.enum([...CREATION_SOURCES, "All"]).optional(),
    createdByEmployeeId: z.string().optional(),
    createdByMe: z.enum(["true", "false"]).optional(),
    unassigned: z.enum(["true", "false"]).optional(),
    qualified: z.enum(["true", "false"]).optional(),
    service: z.string().optional(),
    employeeId: z.string().optional(),
  }),
  create: z.object({
    clientId: objectIdish.optional(),
    clientName: z.string().trim().min(1).max(160).optional(),
    contactPersonName: z.string().trim().max(120).optional(),
    phone: phoneInput,
    alternatePhone: optionalPhoneInput,
    company: z.string().trim().max(160).optional(),
    email: z.string().email().max(254).optional().or(z.literal("")),
    service: z.string().trim().min(1, "Service is required").max(120),
    requirement: z.string().trim().min(1, "Requirement is required").max(5000),
    description: z.string().max(5000).optional().default(""),
    quantitySizeDimensions: z.string().trim().max(300).optional(),
    internalRemarks: z.string().trim().max(2000).optional(),
    referenceWebsite: z.string().optional(),
    deadline: optionalDate,
    enquiryDate: optionalDate,
    budget: z.string().trim().max(50).optional(),
    locationAddress: z.string().trim().max(500).optional(),
    preferredContactTime: z.string().trim().max(120).optional(),
    notes: z.string().trim().max(2000).optional(),
    source: z.enum(LEAD_SOURCES).default("Manual"),
    priority: z.enum(PRIORITIES).default("MEDIUM"),
    quality: z.enum(LEAD_QUALITIES).optional(),
    assignedEmployeeId: objectIdish.optional().or(z.literal("")),
  }),
  update: z.object({
    contactPersonName: z.string().trim().max(120).optional(),
    alternatePhone: optionalPhoneInput,
    requirement: z.string().trim().min(1).max(5000).optional(),
    description: z.string().max(5000).optional(),
    quantitySizeDimensions: z.string().trim().max(300).optional(),
    internalRemarks: z.string().trim().max(2000).optional(),
    service: z.string().trim().max(120).optional(),
    referenceWebsite: z.string().optional(),
    deadline: optionalDate,
    enquiryDate: optionalDate,
    budget: z.string().trim().max(50).optional(),
    locationAddress: z.string().trim().max(500).optional(),
    preferredContactTime: z.string().trim().max(120).optional(),
    notes: z.string().trim().max(2000).optional(),
    source: z.enum(LEAD_SOURCES).optional(),
    priority: z.enum(PRIORITIES).optional(),
    quality: z.enum(LEAD_QUALITIES).nullable().optional(),
    status: z.enum(LEAD_STATUSES).optional(),
    company: z.string().optional(),
    email: z.string().email().optional().or(z.literal("")),
  }),
  employeeUpdate: z.object({
    contactPersonName: z.string().trim().max(120).optional(),
    alternatePhone: optionalPhoneInput,
    company: z.string().trim().max(160).optional(),
    email: z.string().email().max(254).optional().or(z.literal("")),
    service: z.string().trim().min(1).max(120).optional(),
    requirement: z.string().trim().min(1).max(5000).optional(),
    description: z.string().max(5000).optional(),
    quantitySizeDimensions: z.string().trim().max(300).optional(),
    locationAddress: z.string().trim().max(500).optional(),
    preferredContactTime: z.string().trim().max(120).optional(),
    notes: z.string().trim().max(2000).optional(),
  }).strict(),
  assign: z.object({
    employeeId: objectIdish,
    reason: z.string().trim().max(500).optional().default(""),
  }),
  status: z.object({ status: z.enum(LEAD_STATUSES) }),
  quality: z.object({
    quality: z.enum(LEAD_QUALITIES),
    reason: z.string().trim().max(500).optional().default(""),
  }),
  confirmImport: z.object({
    previewToken: z.string().trim().min(20).max(200),
    selectedSheets: z.array(z.string().trim().min(1).max(120)).min(1).max(10).optional(),
    importMode: z.enum(["CREATE_SKIP_DUPLICATES", "DRY_RUN"]).default("CREATE_SKIP_DUPLICATES"),
  }),
  exportQuery: z.object({
    format: z.enum(["xlsx", "csv"]).default("xlsx"),
    search: z.string().trim().optional(),
    status: z.enum([...LEAD_STATUSES, "All"]).optional(),
    priority: z.enum([...PRIORITIES, "All"]).optional(),
    quality: z.enum([...LEAD_QUALITIES, "UNCLASSIFIED", "All"]).optional(),
    source: z.enum([...LEAD_SOURCES, "All"]).optional(),
    service: z.string().trim().optional(),
    employeeId: z.string().trim().optional(),
    from: z.string().trim().optional(),
    to: z.string().trim().optional(),
    includeFollowUps: z.enum(["true", "false"]).optional(),
    includeVisits: z.enum(["true", "false"]).optional(),
  }),
  followUp: z.object({
    communicationType: z.enum(FOLLOW_UP_COMMUNICATION_TYPES),
    callResponse: z.string().trim().superRefine((val, ctx) => {
      if (!normaliseCallResponse(val)) {
        ctx.addIssue({ code: "custom", message: "Invalid call response category" });
      }
    }).optional(),
    contactedAt: z.iso.datetime(),
    customerResponse: z.string().trim().max(3000).optional().default(""),
    discussionNotes: z.string().trim().min(1).max(5000),
    nextFollowUpAt: z.iso.datetime().optional(),
    interestLevel: z.enum(FOLLOW_UP_INTEREST_LEVELS),
    quotationRequired: z.boolean().default(false),
    employeeRemarks: z.string().trim().max(2000).optional().default(""),
  }),
  followUpAuthorization: z.object({
    additionalAttempts: z.coerce.number().int().min(1).max(4),
  }),
  dealClosureRequest: z.object({
    quotationId: objectIdish.optional().or(z.literal("")),
    reasonCategory: z.enum([
      "Price too high",
      "Competitor selected",
      "Budget unavailable",
      "Requirement cancelled",
      "Not interested",
      "Other",
    ]),
    reason: z.string().trim().min(2, "Provide closure remarks").max(2000),
  }),
  dealClosureReview: z.object({
    action: z.enum(["APPROVE", "REJECT"]),
    note: z.string().trim().max(2000).optional().default(""),
  }),
  dealClosureReopen: z.object({
    note: z.string().trim().max(1000).optional().default(""),
  }),
};

/* Work ------------------------------------------------------------------- */
export const workSchemas = {
  list: paginationQuery.extend({
    status: z.enum([...WORK_STATUSES, "All"]).optional(),
    priority: z.enum([...PRIORITIES, "All"]).optional(),
    employeeId: z.string().optional(),
    clientId: z.string().optional(),
    leadId: z.string().optional(),
    upcomingOnly: z.enum(["true", "false"]).optional(),
  }),
  create: z.object({
    leadId: objectIdish.optional(),
    clientId: objectIdish,
    title: z.string().min(1, "Title is required"),
    description: z.string().optional().default(""),
    scope: z.string().trim().max(5000).optional().default(""),
    deliverables: z.string().trim().max(5000).optional().default(""),
    service: z.string().min(1, "Service is required"),
    priority: z.enum(PRIORITIES).default("MEDIUM"),
    startDate: optionalDate,
    deadline: z.union([z.string(), z.date()]),
    employeeId: objectIdish.optional().or(z.literal("")),
    projectId: objectIdish.optional(),
    teamDepartment: z.string().trim().max(120).optional().default(""),
  }),
  update: z.object({
    title: z.string().min(1).optional(),
    description: z.string().optional(),
    priority: z.enum(PRIORITIES).optional(),
    deadline: optionalDate,
    progress: z.coerce.number().min(0).max(100).optional(),
  }),
  assign: z.object({ employeeId: objectIdish }),
  progress: z.object({
    progress: z.coerce.number().min(0).max(100).optional(),
    start: z.boolean().optional(),
    progressNote: z.string().trim().max(2000).optional(),
    blockedReason: z.string().trim().max(1000).optional(),
  }).refine((value) => Object.keys(value).length > 0, "Provide at least one progress update"),
  revision: z.object({
    notes: z.string().min(1, "Describe the changes required"),
    priority: z.enum(PRIORITIES).default("MEDIUM"),
    deadline: optionalDate,
  }),
  submit: z.object({
    summary: z.string().trim().min(1, "A summary is required").max(5000),
    remarks: z.string().trim().max(3000).optional().default(""),
    timeSpent: z.string().trim().max(100).optional().default(""),
  }),
};

export const followUpSchemas = {
  list: paginationQuery.extend({
    bucket: z.enum(["All", "upcoming", "today", "overdue"]).optional(),
    callResponse: z.enum([...CALL_RESPONSES, "All"]).optional(),
  }),
};

const visitLocationRefine = (value, ctx) => {
  const isVirtual = value.visitType === "VIRTUAL_MEETING" || value.locationType === "VIRTUAL";
  if (isVirtual) {
    if (!value.meetingLink || !/^https?:\/\/\S+$/i.test(value.meetingLink.trim())) {
      ctx.addIssue({
        code: "custom",
        path: ["meetingLink"],
        message: "A valid http(s) meeting link is required for virtual visits",
      });
    }
  } else if (!value.locationAddress || value.locationAddress.trim().length < 3) {
    ctx.addIssue({
      code: "custom",
      path: ["locationAddress"],
      message: "Location address is required for in-person visits",
    });
  }
  if (value.scheduledEnd) {
    const start = new Date(value.scheduledStart);
    const end = new Date(value.scheduledEnd);
    if (!Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime()) && end <= start) {
      ctx.addIssue({
        code: "custom",
        path: ["scheduledEnd"],
        message: "End time must be after start time",
      });
    }
  }
};

export const visitSchemas = {
  list: paginationQuery.extend({
    leadId: z.string().trim().optional(),
    status: z.enum([...VISIT_STATUSES, "All"]).optional(),
    visitType: z.enum([...VISIT_TYPES, "All"]).optional(),
    employeeId: z.string().trim().optional(),
    bucket: z.enum(["All", "upcoming", "today", "overdue", "completed", "cancelled"]).optional(),
    from: z.string().trim().optional(),
    to: z.string().trim().optional(),
  }),
  report: z.object({
    from: z.string().trim().optional(),
    to: z.string().trim().optional(),
    employeeId: z.string().trim().optional(),
  }),
  create: z.object({
    visitType: z.enum(VISIT_TYPES),
    title: z.string().trim().min(2, "Title is required").max(160),
    scheduledStart: z.iso.datetime(),
    scheduledEnd: z.iso.datetime().optional(),
    timezone: z.literal("Asia/Kolkata").default("Asia/Kolkata"),
    locationType: z.enum(VISIT_LOCATION_TYPES),
    locationAddress: z.string().trim().max(500).optional().default(""),
    meetingLink: z.string().trim().max(500).optional().default(""),
    customerContactPerson: z.string().trim().max(120).optional().default(""),
    notes: z.string().trim().max(3000).optional().default(""),
    assignedEmployeeId: objectIdish.optional().or(z.literal("")),
  }).superRefine(visitLocationRefine),
  reschedule: z.object({
    scheduledStart: z.iso.datetime(),
    scheduledEnd: z.iso.datetime().optional(),
    locationType: z.enum(VISIT_LOCATION_TYPES).optional(),
    locationAddress: z.string().trim().max(500).optional(),
    meetingLink: z.string().trim().max(500).optional(),
    reason: z.string().trim().min(2, "Provide a reschedule reason").max(1000),
  }).superRefine((value, ctx) => {
    if (value.scheduledEnd) {
      const start = new Date(value.scheduledStart);
      const end = new Date(value.scheduledEnd);
      if (!Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime()) && end <= start) {
        ctx.addIssue({ code: "custom", path: ["scheduledEnd"], message: "End time must be after start time" });
      }
    }
    if (value.locationType === "VIRTUAL" && value.meetingLink !== undefined && !/^https?:\/\/\S+$/i.test(value.meetingLink.trim())) {
      ctx.addIssue({ code: "custom", path: ["meetingLink"], message: "A valid http(s) meeting link is required" });
    }
  }),
  complete: z.object({
    outcome: z.enum(VISIT_OUTCOMES),
    customerResponse: z.string().trim().max(3000).optional().default(""),
    notes: z.string().trim().max(3000).optional().default(""),
  }).superRefine((value, ctx) => {
    if (!value.customerResponse.trim() && !value.notes.trim()) {
      ctx.addIssue({
        code: "custom",
        path: ["notes"],
        message: "Provide visit remarks or customer response when completing a visit",
      });
    }
  }),
  cancel: z.object({
    cancellationReason: z.string().trim().min(2, "Cancellation reason is required").max(1000),
  }),
};

const quotationLineItem = z.object({
  serviceId: z.string().regex(/^[a-f\d]{24}$/i).optional().or(z.literal("")),
  serviceName: z.string().trim().min(1).max(160),
  description: z.string().trim().max(2000).optional().default(""),
  quantityMilli: z.number().int().min(1).max(1_000_000_000),
  unit: z.string().trim().min(1).max(40),
  unitRatePaise: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  discountBps: z.number().int().min(0).max(10_000).default(0),
  taxRateBps: z.number().int().min(0).max(10_000).default(0),
});

const quotationDraftFields = {
  title: z.string().trim().min(2, "Quotation title is required").max(200).optional().default(""),
  scopeOfWork: z.string().trim().max(5000).optional().default(""),
  deliverables: z.string().trim().max(5000).optional().default(""),
  estimatedTimeline: z.string().trim().max(300).optional().default(""),
  exclusions: z.string().trim().max(3000).optional().default(""),
  advancePaymentType: z.enum(["NONE", "PERCENTAGE", "FIXED_INR"]).optional().default("NONE"),
  advancePaymentValue: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional().default(0),
  paymentMilestones: z.string().trim().max(3000).optional().default(""),
  lineItems: z.array(quotationLineItem).min(1).max(100),
  validFrom: z.iso.datetime(),
  validUntil: z.iso.datetime(),
  currency: z.literal("INR").default("INR"),
  paymentTerms: z.string().trim().max(3000).optional().default(""),
  termsAndConditions: z.string().trim().max(8000).optional().default(""),
  internalNotes: z.string().trim().max(3000).optional().default(""),
  followUpId: objectIdish.optional().or(z.literal("")),
};

function validateQuotationDates(value, context) {
  if (new Date(value.validUntil) < new Date(value.validFrom)) {
    context.addIssue({ code: "custom", path: ["validUntil"], message: "Valid until must be on or after valid from" });
  }
  if (value.advancePaymentType === "PERCENTAGE" && Number(value.advancePaymentValue ?? 0) > 10_000) {
    context.addIssue({ code: "custom", path: ["advancePaymentValue"], message: "Advance percentage cannot exceed 100%" });
  }
}

export const quotationSchemas = {
  list: paginationQuery.extend({
    status: z.enum([...QUOTATION_STATUSES, "All"]).optional(),
    leadId: z.string().optional(),
    expiringOnly: z.enum(["true", "false"]).optional(),
  }),
  create: z.object({
    leadId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
    clientId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
    assignedSalesEmployeeId: z.string().regex(/^[a-f\d]{24}$/i).optional().or(z.literal("")),
    ...quotationDraftFields,
  }).superRefine((value, context) => {
    if (!value.leadId && !value.clientId) {
      context.addIssue({ code: "custom", path: ["leadId"], message: "Select a lead or a client" });
    }
    validateQuotationDates(value, context);
  }),
  draft: z.object(quotationDraftFields).superRefine(validateQuotationDates),
  submit: z.object({}),
  approve: z.object({}),
  reject: z.object({ reason: z.string().trim().min(1).max(2000) }),
  revisionRequest: z.object({ reason: z.string().trim().min(1).max(2000) }),
  send: z.object({
    sentMethod: z.enum(["EMAIL", "WHATSAPP", "IN_PERSON", "OTHER"]),
    sentReference: z.string().trim().max(300).optional().default(""),
    sentNote: z.string().trim().max(1500).optional().default(""),
  }),
  customerDecision: z.object({
    decision: z.enum(["ACCEPTED", "REJECTED", "CHANGES_REQUESTED"]),
    evidenceType: z.enum(CUSTOMER_DECISION_EVIDENCE_TYPES).default("OTHER"),
    evidenceReference: z.string().trim().max(300).optional().default(""),
    note: z.string().trim().max(2000).optional().default(""),
    requestedAmountPaise: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    requestedChanges: z.string().trim().max(3000).optional().default(""),
    followUpDate: optionalDate,
    rejectionCategory: z.string().trim().max(120).optional().default(""),
  }),
  verifyCustomerDecision: z.object({
    note: z.string().trim().max(2000).optional().default(""),
    evidenceReference: z.string().trim().max(300).optional().default(""),
  }),
  followUpWithQuotation: z.object({
    existingFollowUpId: objectIdish.optional().or(z.literal("")),
    followUp: z.object({
      communicationType: z.enum(FOLLOW_UP_COMMUNICATION_TYPES),
      callResponse: z.string().trim().superRefine((val, ctx) => {
        if (!normaliseCallResponse(val)) {
          ctx.addIssue({ code: "custom", message: "Invalid call response category" });
        }
      }).optional(),
      contactedAt: z.iso.datetime(),
      customerResponse: z.string().trim().max(3000).optional().default(""),
      discussionNotes: z.string().trim().min(1).max(5000),
      nextFollowUpAt: z.iso.datetime().optional(),
      interestLevel: z.enum(FOLLOW_UP_INTEREST_LEVELS),
      quotationRequired: z.boolean().default(true),
      employeeRemarks: z.string().trim().max(2000).optional().default(""),
    }),
    quotation: z.object({
      draftId: objectIdish.optional().or(z.literal("")),
      submitForApproval: z.boolean().default(false),
      assignedSalesEmployeeId: objectIdish.optional().or(z.literal("")),
      ...quotationDraftFields,
    }).superRefine(validateQuotationDates),
  }),
  convertToWork: z.object({
    title: z.string().trim().min(2, "Work order title is required").max(200),
    description: z.string().trim().max(5000).optional().default(""),
    scope: z.string().trim().max(5000).optional().default(""),
    deliverables: z.string().trim().max(5000).optional().default(""),
    service: z.string().trim().min(1).max(160).optional(),
    priority: z.enum(PRIORITIES).default("MEDIUM"),
    startDate: optionalDate,
    deadline: z.union([z.string(), z.date()]),
    employeeId: objectIdish.optional().or(z.literal("")),
    projectId: objectIdish.optional().or(z.literal("")),
    teamDepartment: z.string().trim().max(120).optional().default(""),
    notes: z.string().trim().max(3000).optional().default(""),
  }),
  expire: z.object({}),
  revision: z.object({}),
  pdf: z.object({ version: z.coerce.number().int().positive().optional() }),
};

/* Employees and clients --------------------------------------------------- */
export const employeeSchemas = {
  list: paginationQuery.extend({
    availability: z.enum([...AVAILABILITY, "All"]).optional(),
    status: z.enum(["Active", "Inactive", "All"]).optional(),
    department: z.enum([...EMPLOYEE_DEPARTMENTS, "All"]).optional(),
    includeInactive: z.enum(["true", "false"]).optional(),
  }),
  create: z.object({
    name: z.string().trim().min(2).max(160),
    role: z.string().trim().min(2, "Designation is required").max(120),
    email: z.string().trim().email().max(254),
    phone: phoneInput,
    alternatePhone: optionalPhoneInput,
    department: z.enum(EMPLOYEE_DEPARTMENTS).optional(),
    employmentType: z.enum(EMPLOYMENT_TYPES).optional(),
    address: z.string().trim().max(300).optional(),
    city: z.string().trim().max(120).optional(),
    reportingManager: objectIdish.optional().or(z.literal("")),
    availability: z.enum(AVAILABILITY).default("Available"),
    skills: z.array(z.string()).default([]),
    joinedAt: optionalDate,
    isActive: z.boolean().default(true),
    createLogin: z.literal(false).optional(),
    password: z.never().optional(),
  }),
  update: z.object({
    name: z.string().trim().min(2).max(160).optional(),
    role: z.string().trim().min(2).max(120).optional(),
    email: z.string().trim().email().max(254).optional(),
    phone: phoneInput.optional(),
    alternatePhone: optionalPhoneInput,
    department: z.enum(EMPLOYEE_DEPARTMENTS).optional(),
    employmentType: z.enum(EMPLOYMENT_TYPES).optional(),
    address: z.string().trim().max(300).optional(),
    city: z.string().trim().max(120).optional(),
    reportingManager: objectIdish.optional().or(z.literal("")),
    availability: z.enum(AVAILABILITY).optional(),
    skills: z.array(z.string()).optional(),
    isActive: z.boolean().optional(),
  }),
  access: z.object({ enabled: z.boolean() }),
};

export const clientSchemas = {
  list: paginationQuery,
  create: z.object({
    name: z.string().min(2),
    company: z.string().optional(),
    phone: z.string().min(6),
    email: z.string().email().optional().or(z.literal("")),
  }),
  update: z.object({
    name: z.string().min(2).optional(),
    company: z.string().optional(),
    email: z.string().email().optional().or(z.literal("")),
    phone: z.string().min(6).optional(),
  }),
};

/* Projects and services --------------------------------------------------- */
export const projectSchemas = {
  list: paginationQuery.extend({ status: z.enum([...PROJECT_STATUSES, "All"]).optional() }),
  create: z.object({
    name: z.string().min(2),
    clientId: objectIdish,
    services: z.array(z.string()).default([]),
    teamIds: z.array(objectIdish).default([]),
    deadline: z.union([z.string(), z.date()]),
    status: z.enum(PROJECT_STATUSES).default("Planning"),
  }),
  update: z.object({
    name: z.string().min(2).optional(),
    services: z.array(z.string()).optional(),
    teamIds: z.array(objectIdish).optional(),
    deadline: optionalDate,
    status: z.enum(PROJECT_STATUSES).optional(),
    progress: z.coerce.number().min(0).max(100).optional(),
  }),
  comment: z.object({ message: z.string().min(1) }),
  task: z.object({ title: z.string().min(1), assigneeId: objectIdish.optional() }),
  toggleTask: z.object({ done: z.boolean() }),
};

export const serviceSchemas = {
  create: z.object({
    name: z.string().min(2),
    description: z.string().optional().default(""),
    icon: z.string().optional().default("Sparkles"),
  }),
  update: z.object({
    name: z.string().min(2).optional(),
    description: z.string().optional(),
    icon: z.string().optional(),
    status: z.enum(["Active", "Disabled"]).optional(),
  }),
};

/* Notifications and files -------------------------------------------------- */
export const notificationSchemas = {
  list: paginationQuery.extend({
    category: z.enum([...NOTIFICATION_CATEGORIES, "All"]).optional(),
    unreadOnly: z.enum(["true", "false"]).optional(),
  }),
  read: z.object({ read: z.boolean().optional() }),
  registerDevice: z.object({
    token: z.string().trim().min(20).max(512),
    platform: z.enum(["WEB", "ANDROID", "IOS"]).default("WEB"),
    deviceLabel: z.string().trim().max(120).optional(),
  }),
  unregisterDevice: z.object({
    token: z.string().trim().min(20).max(512),
  }),
  updatePreferences: z.object({
    inApp: z.boolean().optional(),
    push: z.boolean().optional(),
    email: z.boolean().optional(),
    mutedEvents: z.array(z.string().trim().max(80)).max(30).optional(),
  }),
};

export const fileSchemas = {
  list: paginationQuery.extend({ category: z.enum([...FILE_CATEGORIES, "All"]).optional() }),
  upload: z.object({
    category: z.enum(FILE_CATEGORIES).default("Documents"),
    clientId: objectIdish.optional(),
    projectId: objectIdish.optional(),
    workId: objectIdish.optional(),
  }),
};

/* WhatsApp ----------------------------------------------------------------- */
export const whatsappSchemas = {
  conversations: paginationQuery.extend({
    filter: z.enum([...CONVERSATION_STATUSES, "All", "Unread"]).optional(),
  }),
  send: z.object({
    conversationId: objectIdish.optional(),
    to: z.string().min(6).optional(),
    message: z.string().min(1, "Message cannot be empty"),
  }),
  botStep: z.object({
    order: z.coerce.number().int().min(1).optional(),
    title: z.string().min(1),
    message: z.string().min(1),
    collectsField: z.string().optional(),
    options: z.array(z.object({ label: z.string().min(1) })).optional(),
    active: z.boolean().optional(),
  }),
  reorder: z.object({ ids: z.array(objectIdish).min(1) }),
  faq: z.object({
    question: z.string().trim().min(3).max(500),
    answer: z.string().trim().min(1).max(2000),
    keywords: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
    category: z.string().trim().max(60).optional(),
    active: z.boolean().optional(),
    order: z.coerce.number().int().min(0).optional(),
  }),
};

/* Settings ----------------------------------------------------------------- */
export const settingsSchemas = {
  whatsapp: z.object({
    businessAccountId: z.string().optional(),
    phoneNumberId: z.string().optional(),
    webhookUrl: z.string().url().optional().or(z.literal("")),
    autoLeadCreationEnabled: z.boolean().optional(),
  }),
  general: z.object({
    agencyName: z.string().min(2).optional(),
    supportEmail: z.string().email().optional(),
    supportPhone: z.string().optional(),
    timezone: z.string().optional(),
  }),
  ai: z.object({
    enabled: z.boolean().optional(),
    confidenceThreshold: z.number().min(0).max(1).optional(),
    contextMessages: z.number().int().min(1).max(30).optional(),
  }),
};

/* Communications, Email Templates, Payments, Chat -------------------------- */
export const communicationSchemas = {
  updateSettings: z.object({
    emailAutomationEnabled: z.boolean().optional(),
    fcmNotificationsEnabled: z.boolean().optional(),
    approvalRequiredForScheduled: z.boolean().optional(),
    senderName: z.string().trim().min(2).max(120).optional(),
    senderEmail: z.string().trim().email().max(254).optional(),
    replyToEmail: z.string().trim().email().max(254).optional().or(z.literal("")),
    providerPreference: z.literal("smtp").optional(),
  }),
  testEmail: z.object({
    recipientEmail: z.string().trim().email().max(254),
    templateKey: z.enum(EMAIL_TEMPLATE_KEYS).default("QUOTATION_READY"),
  }),
  updateTemplate: z.object({
    name: z.string().trim().min(2).max(160).optional(),
    subject: z.string().trim().min(2).max(300).optional(),
    htmlBody: z.string().min(10).max(30000).optional(),
    textBody: z.string().min(4).max(15000).optional(),
    active: z.boolean().optional(),
  }),
  previewTemplate: z.object({
    variables: z.record(z.string(), z.unknown()).optional(),
  }),
  listEmails: paginationQuery.extend({
    status: z.enum(["QUEUED", "PROCESSING", "SENT", "FAILED", "CANCELLED", "SUPPRESSED", "All"]).optional(),
    category: z.enum(["SECURITY", "QUOTATION", "WORK", "PAYMENT", "MANUAL", "All"]).optional(),
    templateKey: z.string().optional(),
    leadId: z.string().optional(),
    quotationId: z.string().optional(),
    workId: z.string().optional(),
    paymentId: z.string().optional(),
  }),
  sendQuotationEmail: z.object({
    recipientEmail: z.string().trim().email().max(254).optional(),
    subject: z.string().trim().min(2).max(300).optional(),
    message: z.string().trim().max(5000).optional(),
    attachPdf: z.boolean().default(true),
  }),
  notifyWorkCustomer: z.object({
    recipientEmail: z.string().trim().email().max(254).optional(),
    templateKey: z.enum([
      "WORK_ORDER_STARTED",
      "PROJECT_PROGRESS_UPDATE",
      "WORK_MILESTONE_COMPLETED",
      "WORK_COMPLETION",
    ]).default("PROJECT_PROGRESS_UPDATE"),
    message: z.string().trim().max(4000).optional(),
  }),
  addSuppression: z.object({
    email: z.string().trim().email().max(254),
    reason: z.string().trim().min(2).max(200).default("OPT_OUT"),
  }),
};

export const paymentSchemas = {
  list: paginationQuery.extend({
    status: z.enum([...PAYMENT_STATUSES, "All"]).optional(),
    workId: z.string().optional(),
    quotationId: z.string().optional(),
    clientId: z.string().optional(),
  }),
  create: z.object({
    workId: objectIdish.optional(),
    quotationId: objectIdish.optional(),
    leadId: objectIdish.optional(),
    clientId: objectIdish.optional(),
    paymentMilestone: z.string().trim().min(2).max(200),
    amountDuePaise: z.coerce.number().int().positive(),
    dueDate: optionalDate,
    paymentMethod: z.enum(PAYMENT_METHODS).default("BANK_TRANSFER"),
    notes: z.string().trim().max(2000).optional(),
    sendRequestEmail: z.boolean().default(false),
  }),
  update: z.object({
    amountReceivedPaise: z.coerce.number().int().min(0).optional(),
    paymentDate: optionalDate,
    paymentMethod: z.enum(PAYMENT_METHODS).optional(),
    referenceId: z.string().trim().max(200).optional(),
    dueDate: optionalDate,
    status: z.enum(PAYMENT_STATUSES).optional(),
    notes: z.string().trim().max(2000).optional(),
    verifyPayment: z.boolean().optional(),
    sendReceiptEmail: z.boolean().optional(),
  }),
  requestReminder: z.object({
    message: z.string().trim().max(2000).optional(),
  }),
};

export const chatSchemas = {
  createConversation: z.object({
    type: z.enum(["DIRECT", "LEAD", "WORK"]),
    targetUserId: objectIdish.optional(),
    leadId: objectIdish.optional(),
    workId: objectIdish.optional(),
  }),
  sendMessage: z.object({
    body: z.string().trim().min(1, "Message cannot be empty").max(4000),
    clientMessageId: z.string().trim().max(120).optional(),
  }),
};
