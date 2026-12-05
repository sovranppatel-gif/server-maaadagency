import fs from "node:fs/promises";
import path from "node:path";
import { FileAsset } from "../models/FileAsset.js";
import { Setting } from "../models/Setting.js";
import { UPLOAD_ROOT } from "../middleware/upload.js";
import { loadGeneralSettings } from "./settings.service.js";

export const BILLING_SETTINGS_KEY = "billing.config";

export async function loadAgencyBillingDetails() {
  const [general, stored] = await Promise.all([
    loadGeneralSettings(),
    Setting.get(BILLING_SETTINGS_KEY, {}),
  ]);
  const settings = stored || {};
  const details = {
    agencyName: general.agencyName || "",
    legalName: settings.legalName || "",
    registeredAddress: settings.registeredAddress || "",
    gstin: settings.gstin || "",
    stateCode: settings.stateCode || "",
    billingEmail: settings.billingEmail || general.supportEmail || "",
    billingPhone: settings.billingPhone || general.supportPhone || "",
    logoAssetId: settings.logoAssetId || "",
    defaultPaymentTerms: settings.defaultPaymentTerms || "Payment due upon receipt unless agreed otherwise in writing.",
  };
  const missingTaxFields = [];
  if (!details.legalName) missingTaxFields.push("Agency legal name");
  if (!details.registeredAddress) missingTaxFields.push("Registered billing address");
  if (!details.gstin) missingTaxFields.push("Agency GSTIN");
  return { details, missingTaxFields };
}

export async function resolveBillingLogoPath(agencyDetails) {
  if (!agencyDetails?.logoAssetId) return null;
  const asset = await FileAsset.findById(agencyDetails.logoAssetId).select("storedName mimeType").lean();
  if (!asset || !asset.storedName || !["image/png", "image/jpeg"].includes(asset.mimeType)) {
    throw new Error("Configured billing logo asset is missing or is not a supported PNG/JPEG image");
  }
  const storedName = path.basename(asset.storedName);
  if (storedName !== asset.storedName) throw new Error("Configured billing logo has an invalid stored path");
  const logoPath = path.join(UPLOAD_ROOT, storedName);
  await fs.access(logoPath);
  return logoPath;
}
