export const STATS_NOTICE = "Delivery stats could not be loaded; counts may be incomplete.";

/** Runs a read; on error logs it and returns the fallback so the page still renders. */
export async function readOrFallback<T>(
  load: () => Promise<T>,
  fallback: T,
  label: string,
): Promise<{ value: T; failed: boolean }> {
  try {
    return { value: await load(), failed: false };
  } catch (error) {
    console.error(`${label} failed`, error);
    return { value: fallback, failed: true };
  }
}
