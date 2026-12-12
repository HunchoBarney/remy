/** IPv4 as is; IPv6 expanded and cut to its /64, the block one customer gets. */
export function rateLimitKey(ip: string | null) {
  if (!ip) return "local";
  if (!ip.includes(":") || ip.includes(".")) return ip;
  const [head, tail = ""] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = ip.includes("::")
    ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right]
    : left;
  return groups
    .slice(0, 4)
    .map((g) => parseInt(g || "0", 16).toString(16))
    .join(":");
}

export function json(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

export async function verifyTurnstile(
  secret: string,
  token: string,
  ip: string | null,
  {
    action,
    allowMissingAction = false,
  }: {
    action: string;
    allowMissingAction?: boolean;
  },
) {
  const body = new URLSearchParams({ secret, response: token });
  if (ip) body.set("remoteip", ip);
  try {
    const res = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      { method: "POST", body, signal: AbortSignal.timeout(5000) },
    );
    if (!res.ok) return false;
    const data = (await res.json()) as { success?: boolean; action?: string };
    return (
      data.success === true &&
      (data.action === action || (allowMissingAction && !data.action))
    );
  } catch {
    return false;
  }
}
