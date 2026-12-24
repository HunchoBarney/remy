import { createFileRoute } from "@tanstack/react-router";
import { env } from "cloudflare:workers";
import {
  handleStagingBilling,
  type StagingBillingEnv,
} from "@/lib/staging-billing";

export const Route = createFileRoute("/api/staging-billing")({
  server: {
    handlers: {
      ANY: ({ request }) =>
        handleStagingBilling(request, env as Env & StagingBillingEnv),
    },
  },
});
