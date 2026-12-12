import { createFileRoute } from "@tanstack/react-router";
import { env } from "cloudflare:workers";
import { handleBetaWaitlist } from "@/lib/beta-waitlist.server";

export const Route = createFileRoute("/api/beta-leave")({
  server: {
    handlers: {
      POST: ({ request }) => handleBetaWaitlist(request, env, "leave"),
    },
  },
});
