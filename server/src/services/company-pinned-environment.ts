import { companies, type Db } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { unprocessable } from "../errors.js";

/** Error code for selections and writes refused because a company is pinned. */
export const ENVIRONMENT_PINNED_BY_COMPANY = "environment_pinned_by_company";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Reads the company's pinned execution environment straight from the
 * database. Non-company scopes (the instance settings guard passes
 * "instance") have no pin.
 */
export async function readCompanyRequiredEnvironmentId(db: Db, companyId: string): Promise<string | null> {
  if (!UUID_RE.test(companyId)) return null;
  const [row] = await db
    .select({ requiredEnvironmentId: companies.requiredEnvironmentId })
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1);
  return row?.requiredEnvironmentId ?? null;
}

/** Refuses (422) a pinned company's selection of any other environment. */
export function assertSelectionMatchesPin(pin: string | null, environmentId: string | null | undefined): void {
  if (!pin || environmentId === undefined || environmentId === null) return;
  if (environmentId !== pin) {
    throw unprocessable(
      "This company is pinned to one execution environment by the instance admin; other environments cannot be selected.",
      { code: ENVIRONMENT_PINNED_BY_COMPANY, requiredEnvironmentId: pin },
    );
  }
}
