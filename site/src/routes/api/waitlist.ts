import { createFileRoute } from "@tanstack/react-router";
import { env } from "cloudflare:workers";
import { handleBetaWaitlist } from "@/lib/beta-waitlist.server";

export const Route = createFileRoute("/api/waitlist")({
  server: {
    handlers: {
      POST: ({ request }) => handleBetaWaitlist(request, env, "signup"),
    },
  },
});
