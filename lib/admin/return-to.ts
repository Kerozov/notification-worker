/**
 * A `returnTo` form value is only followed when it stays inside /admin.
 * Returns the parsed URL (path + query) or null when the value is unsafe.
 */
export function parseAdminReturnTo(value: string): URL | null {
  const returnTo = value.trim();
  if (
    !(returnTo === "/admin" || returnTo.startsWith("/admin/")) ||
    returnTo.includes("..") ||
    returnTo.includes("\\") ||
    returnTo.indexOf("//", 1) !== -1
  ) {
    return null;
  }

  const url = new URL(returnTo, "https://worker.local");
  const path = url.pathname;
  if (
    url.origin !== "https://worker.local" ||
    path.includes("//") ||
    !(path === "/admin" || path.startsWith("/admin/"))
  ) {
    return null;
  }
  return url;
}
