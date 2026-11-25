import handler, { createServerEntry } from "@tanstack/react-start/server-entry";
import { contentSecurityPolicy, securityHeaders } from "@/lib/security-headers";

export default createServerEntry({
  async fetch(request, opts) {
    const response = await handler.fetch(request, opts);
    if (import.meta.env.DEV) return response;
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(securityHeaders)) {
      headers.set(name, value);
    }
    const init = {
      status: response.status,
      statusText: response.statusText,
      headers,
    };
    if (!headers.get("content-type")?.startsWith("text/html")) {
      return new Response(response.body, init);
    }
    const html = await response.text();
    headers.set("Content-Security-Policy", await contentSecurityPolicy(html));
    return new Response(html, init);
  },
});
