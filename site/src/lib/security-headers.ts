export const securityHeaders = {
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Content-Type-Options": "nosniff",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

const turnstile = "https://challenges.cloudflare.com";

export async function inlineScriptHashes(html: string) {
  const inline = html.matchAll(
    /<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g,
  );
  const hashes = await Promise.all(
    [...inline].map(async ([, body]) => {
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(
          body.replace(/\r\n?/g, "\n").replaceAll("\0", "\uFFFD"),
        ),
      );
      return `'sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}'`;
    }),
  );
  return [...new Set(hashes)].join(" ");
}

export function contentSecurityPolicy(
  scripts: string,
  { allowTurnstile = true } = {},
) {
  return [
    "default-src 'self'",
    `script-src 'self' ${scripts}${allowTurnstile ? ` ${turnstile}` : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "media-src 'self'",
    "font-src 'self'",
    "connect-src 'self'",
    `frame-src ${allowTurnstile ? turnstile : "'none'"}`,
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join("; ");
}
