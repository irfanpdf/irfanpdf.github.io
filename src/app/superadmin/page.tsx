import type { Metadata } from "next";
import { AuthPanel } from "./auth-panel";

/**
 * /superadmin - the dedicated Super Admin URL.
 *
 * Not linked from anywhere on the public site, and noindexed so it never
 * appears in search results either (the root layout ships `index: true` for
 * every other page; this one overrides it).
 *
 * The page itself is the sign-in form and nothing more: it holds no account
 * data, no dashboard content and no privileged markup, because everything it
 * shows comes from the API behind a session check. That is the only way a
 * login page can be reachable while the panel behind it is not.
 */
export const metadata: Metadata = {
  title: "Super Admin",
  description: "Super Admin sign-in for the Irfan PDF website.",
  robots: { index: false, follow: false },
};

export default function SuperAdminPage() {
  return <AuthPanel />;
}
