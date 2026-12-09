import { NextRequest } from "next/server";
import {
  resolveTenantFromRequest,
  unauthorizedResponse,
} from "@/lib/auth/tenant";
import { removeRecipientsFromJob } from "@/lib/jobs/campaign";
import { isUuid } from "@/lib/jobs/query";
import { removeRecipientsBodySchema } from "@/lib/validation/email-job";

type RouteContext = {
  params: Promise<{ id: string }>;
};

export async function POST(request: NextRequest, context: RouteContext) {
  const tenant = await resolveTenantFromRequest(request);

  if (!tenant) {
    return unauthorizedResponse();
  }

  const { id } = await context.params;
  if (!isUuid(id)) {
    return Response.json({ error: "Job not found" }, { status: 404 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = removeRecipientsBodySchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: "Validation failed", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  try {
    const report = { notRemoved: [] as string[] };
    const job = await removeRecipientsFromJob(
      tenant.id,
      id,
      parsed.data.emails,
      report,
    );

    if (!job) {
      return Response.json(
        { error: "Job not found or not pending" },
        { status: 409 },
      );
    }

    return Response.json({
      jobId: job.id,
      status: job.status,
      recipientCount: job.recipients.length,
      recipients: job.recipients,
      // Still on the campaign: their pocket does not exist yet or is sending.
      notRemoved: report.notRemoved,
    });
  } catch (error) {
    console.error("POST /jobs/[id]/recipients/remove:", error);
    return Response.json({ error: "Failed to update recipients" }, { status: 500 });
  }
}
