import { task } from "@trigger.dev/sdk/v3";
import { invokeWorkerJobProcess } from "@/lib/trigger/worker-fetch";

export const sendSmsJobTask = task({
  id: "send-sms-job",
  // Longer than the route (maxDuration 300 s): a large send must not end the
  // run while the worker is still sending.
  maxDuration: 360,
  retry: {
    maxAttempts: 3,
  },
  run: async (payload: { jobId: string }) => {
    return invokeWorkerJobProcess("sms", payload.jobId);
  },
});
