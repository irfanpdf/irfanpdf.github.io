import type { Metadata } from "next";
import { AdminShell } from "./shell";

/**
 * /superadmin/app - the dashboard itself.
 *
 * This route is intercepted by functions/superadmin/app/[[...path]].ts
 * before the exported HTML is served, so an unauthenticated request gets
 * 401 access_denied instead of the page. The page holds no data either way:
 * every figure below is fetched from the API with the session cookie, so the
 * guard and the data path enforce the same rule independently.
 */
export const metadata: Metadata = {
  title: "Super Admin panel",
  description: "Super Admin control panel for the Irfan PDF website.",
  robots: { index: false, follow: false },
};

export default function SuperAdminAppPage() {
  return <AdminShell />;
}
