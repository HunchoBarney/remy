const CATEGORY_LABELS = [
  ["CATEGORY_PROMOTIONS", "promotions"], ["CATEGORY_SOCIAL", "social"], ["CATEGORY_FORUMS", "forums"], ["CATEGORY_UPDATES", "updates"],
] as const;

export const clutterCategories = (labels: Set<string>) => CATEGORY_LABELS.filter(([label]) => labels.has(label)).map(([, kind]) => kind);

export type GmailRow = Record<string, unknown> & {
  labelIds?: unknown;
  preview?: { subject?: unknown; body?: unknown };
  payload?: GmailRow;
  body?: { attachmentId?: unknown; size?: unknown; data?: unknown };
  message?: GmailRow;
};

export const isGmailRow = (value: unknown): value is GmailRow => !!value && typeof value === "object";
export const gmailLabels = (message: Record<string, unknown>) => new Set<string>(Array.isArray(message.labelIds) ? message.labelIds.map(String) : []);

const ADDRESS = /[\w.+'-]+@[\w-]+(?:\.[\w-]+)+/g;
export const gmailAddresses = (value: unknown): string[] => String(value ?? "").toLowerCase().match(ADDRESS) ?? [];

const HEADER = /^(from|list-unsubscribe(?:-post)?|list-id|precedence|auto-submitted)$/;
const headerKey = (name: string) => (/[-_]/.test(name) ? name : name.replace(/([a-z])([A-Z])/g, "$1-$2")).toLowerCase().replaceAll("_", "-");

export function gmailHeaders(message: unknown): Map<string, string> {
  const headers = new Map<string, string>();
  const read = (value: unknown, depth: number) => {
    if (!value || typeof value !== "object" || depth > 4) return;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item?.name !== "string" || typeof item.value !== "string") continue;
        const key = headerKey(item.name);
        if (HEADER.test(key)) headers.set(key, item.value);
      }
      return;
    }
    for (const [key, inner] of Object.entries(value)) {
      const name = headerKey(key);
      if (typeof inner === "string" && HEADER.test(name)) headers.set(name, inner);
      else if (name === "payload" || name === "headers" || name === "data") read(inner, depth + 1);
    }
  };
  read(message, 0);
  return headers;
}

export function bulkHeaders(headers: Map<string, string>): boolean {
  const auto = headers.get("auto-submitted");
  return headers.has("list-unsubscribe") || headers.has("list-id")
    || (auto !== undefined && !/^no\s*(?:;|$)/i.test(auto.trim()))
    || /^(bulk|list)(?:\s|;|$)/i.test(headers.get("precedence")?.trim() ?? "");
}

const NO_REPLY = /^(?:no[._-]?reply|do[._-]?not[._-]?reply)(?:$|[+._-])/;

export function marketingAddress(address: string, promotions = false): boolean {
  const [local, domain = ""] = address.toLowerCase().split("@");
  return NO_REPLY.test(local) || /^(?:offers?|news(?:letters?)?|marketing|promo(?:tions)?|deals|digests?)(?:$|[+._-])/.test(local)
    || (/^hello(?:$|[+._-])/.test(local) && (promotions || /^(?:email|newsletters?|news|offers?|marketing|promos?|promotions)\./.test(domain)));
}

const TRAVEL = /\b(?:flight|itinerary|boarding pass|check[- ]in|hotel|travel booking|reservation)\b/i;
const BILL = /\b(?:invoice|bill|due|deadline|payment required|renewal)\b/i;
const INVITE = /\b(?:invite|invitation|rsvp|respond by|calendar event)\b/i;
const DELIVERY = /\b(?:shipped|shipping|delivery|tracking|out for delivery|arriving)\b/i;

export function mailHint(subject: string): "travel" | "bill" | "invite" | "delivery" | undefined {
  if (TRAVEL.test(subject)) return "travel";
  if (BILL.test(subject)) return "bill";
  if (INVITE.test(subject)) return "invite";
  if (DELIVERY.test(subject)) return "delivery";
}
