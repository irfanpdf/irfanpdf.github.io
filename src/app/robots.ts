import type { MetadataRoute } from "next";
import { SITE_URL } from "@/data/env";

export const dynamic = "force-static";

export default function robots(): MetadataRoute.Robots {
  return {
    // The Super Admin routes are excluded on purpose: they are not linked
    // from the site, must not be indexed, and their API answers 401 to anyone
    // without a session. `allow: "/"` still covers every public page — the
    // more specific disallow wins for those two prefixes.
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: ["/superadmin/", "/api/superadmin/"],
    },
    ...(SITE_URL ? { sitemap: `${SITE_URL}/sitemap.xml` } : {}),
  };
}
