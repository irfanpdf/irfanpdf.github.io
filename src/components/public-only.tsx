"use client";

import { usePathname } from "next/navigation";

/**
 * Renders its children only outside the Super Admin routes.
 *
 * The root layout owns the public header, footer and assistant for every page
 * in the app, and those three are site chrome: navigation, a Download
 * call-to-action, a support widget. None of them belongs under a sign-in form
 * or a dashboard, so this gate drops them on /superadmin/* and leaves every
 * other route byte-identical — the check can only ever be true on paths that
 * start with that prefix, which no public route does.
 *
 * It is a client component so it can read the path; the server component it
 * wraps (the footer) still renders on the server and is simply discarded when
 * the gate is closed.
 */
export function PublicOnly({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  if (pathname?.startsWith("/superadmin")) return null;
  return <>{children}</>;
}
