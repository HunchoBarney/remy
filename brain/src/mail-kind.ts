import { gmailLabels, gmailHeaders, marketingAddress } from "./gmail-metadata.ts";
import { humanMailSender, ownMail } from "./mail-source.ts";

/**
 * What one email is, decided once for Home, the connect scan and the mail cards.
 * People and his real commitments earn a place in Needs you; promotions, newsletters, automated notices and cold outreach don't.
 */
export type MailKind =
  | "person" | "travel" | "event" | "appointment" | "bill" | "renewal" | "delivery" | "invite" | "account"
  | "promotion" | "newsletter" | "notification" | "outreach";

export interface MailEnvelope {
  from: { name: string; handle?: string };
  subject: string;
  text: string;
  labels?: Iterable<string>;
  headers?: Map<string, string>;
  /** He has written to this address before. */
  known?: boolean;
}

export interface MailVerdict {
  kind: MailKind;
  /** It earns a place in Needs you. */
  home: boolean;
  /** A person wrote it to him, so it is the only kind of mail a reply draft is ever offered for. */
  person: boolean;
}

const NOISE = new Set<MailKind>(["promotion", "newsletter", "notification", "outreach"]);

const PROMO = new RegExp([
  String.raw`\b\d{1,3}\s?%\s?off\b`, String.raw`\bup to \d{1,3}\s?%`, String.raw`\b(?:flash |big |holiday |annual |semi-annual |end of season |clearance )?sale\b`,
  String.raw`\bdeals?\b`, String.raw`\bdiscount`, String.raw`\bsave (?:up to |an extra |big|\$|\d)`, String.raw`\bcoupon`, String.raw`\bpromo(?:tion)? code`, String.raw`\bfree (?:shipping|delivery|gift|trial)\b`,
  String.raw`\blimited[- ]time`, String.raw`\blast chance`, String.raw`\b(?:ends|expires) (?:tonight|today|soon|at midnight|this week)`, String.raw`\bdon'?t miss`, String.raw`\bexclusive\b`,
  String.raw`\bblack friday`, String.raw`\bcyber monday`, String.raw`\bbonus\b`, String.raw`\bclaim (?:your|it|now)`, String.raw`\bprice drop`, String.raw`\bnew arrivals`, String.raw`\bjust dropped`,
  String.raw`\bshop (?:now|the|our)`, String.raw`\bgift guide`, String.raw`\bsweepstakes`, String.raw`\bgiveaway`, String.raw`\bspecial offer`, String.raw`\b(?:from|starting at|only) \$\d`,
  String.raw`\bon sale\b`, String.raw`\bbook now\b`, String.raw`\b(?:earn|get) (?:\d[\d,]* )?(?:bonus )?(?:miles|points)\b`, String.raw`\bpicked for you`, String.raw`\brecommended for you`,
  String.raw`\bwebinar`, String.raw`\blive (?:demo|stream|event)`, String.raw`\bvirtual (?:event|summit)`, String.raw`\bwe miss you`, String.raw`\bcome back\b`, String.raw`\btreat yourself`, String.raw`\bunlock\b`, String.raw`\bupgrade (?:now|today)`,
].join("|"), "i");
const PROMO_BODY = /\b(?:view (?:this email )?in (?:your |a )?browser|shop now|use (?:the )?code|\d{1,3}\s?% off|unsubscribe|manage (?:your )?(?:email )?preferences|email preferences)\b/i;
const NEWSLETTER = /\b(?:newsletter|digest|weekly (?:roundup|recap|update|brief)|this week in|issue #?\d+|edition|daily brief|top stories|read (?:it )?online)\b/i;
const NEWSLETTER_DOMAIN = /(?:^|\.)(?:substack\.com|beehiiv\.com|mailchimpapp\.com|mail\.beehiiv\.com|medium\.com|morningbrew\.com|tldrnewsletter\.com|convertkit\.com|buttondown\.email)$/;
const BOT_DOMAIN = /(?:^|\.)(?:github\.com|githubstatus\.com|vercel\.com|linear\.app|gitlab\.com|slack\.com|linkedin\.com|facebookmail\.com|instagram\.com|x\.com|twitter\.com|discord\.com|reddit(?:mail)?\.com|figma\.com|notion\.so|atlassian\.net|zoom\.us|nextdoor\.com|quora\.com|youtube\.com|tiktok\.com|pinterest\.com|strava\.com|venmo\.com|cash\.app)$/;
const NOTIFY_LOCAL = /^(?:notifications?|notify|alerts?|mailer-daemon|bounces?|automated|bot|updates?|digest|info|news|team|hello|hi|community|social|feedback|survey|marketing|offers?|deals|rewards?|members?|membership|newsletters?|promo(?:tions)?|store|shop|crew|editors?)(?:$|[+._-])/;
const ROLE_LOCAL = /^(?:no[._-]?reply|do[._-]?not[._-]?reply|billing|invoices?|receipts?|orders?|shipping|shipment|tracking|delivery|support|help|care|customer[._-]?(?:service|care|support)|service|accounts?|account[._-]?(?:security|services)|security|verify|auth|admin|sales|events?|tickets?|ticketing|reservations?|bookings?|travel|trips?|itinerary|confirm(?:ation)?s?|statements?|payments?|appointments?|scheduling|calendar(?:[._-]notification)?|invitations?|invites?|contact|mail|email|rentals?|express|fly|flights?)(?:$|[+._-])/;
const SENDING_DOMAIN = /^(?:e|em|email|emails|mail|mailer|mailing|news|info|t|go|marketing|reply|notify|notifications|txn|transactional|messages?|digest|newsletters?|offers|promo)\./;
const NEWSLETTER_SENDER = /\b(?:newsletter|digest|daily|weekly|briefing)\b/i;
const MARKETING_LOCAL = /^(?:offers?|news(?:letters?)?|marketing|promo(?:tions)?|deals|digests?|hello|info|team|store|shop|rewards?|members?)(?:$|[+._-])/;
const BRAND_NAME = /\b(?:team|support|notifications?|news|store|shop|rewards|club|newsletter|inc\.?|llc|crew|digest|alerts?|via)\b/i;

const KINDS: [MailKind, RegExp][] = [
  ["invite", /\b(?:invitation:|updated invitation|invited you|you(?:'re| are) invited|invites you|rsvp|calendar invite|save the date)/i],
  ["travel", /\b(?:flight (?:confirmation|itinerary|receipt|reservation|booking|is confirmed|change|update|delay(?:ed)?|cancel(?:l?ed)?)|flight delayed|(?:trip|travel) (?:confirmation|itinerary|receipt)|itinerary|e-?ticket receipt|boarding pass|check[- ]in (?:is )?(?:now )?open|time to check in|check in (?:now|for your flight)|gate change|seat assignment|train (?:ticket|reservation))/i],
  ["event", /\b(?:your (?:\w+ ){0,3}(?:e-?)?tickets?|tickets? (?:order|confirmation|purchase|are ready|is ready|for (?:your|the) (?:order|event))|(?:e-?)?tickets? (?:inside|attached|confirmed)|order (?:is )?confirmed[^.]{0,40}\b(?:tickets?|admission|passes?|concert|game|show|park)|admission (?:confirmed|tickets?)|mobile (?:ticket|entry))/i],
  ["appointment", /\b(?:appointment|appt\b|(?:dental|dentist|doctor|medical|eye|vet) (?:visit|exam|cleaning)|your visit (?:is |with |on )|(?:reservation|table) (?:at|for \d)|reservation (?:is )?confirmed at|booking at \w+ (?:salon|spa|barber)|session (?:is )?(?:confirmed|scheduled))/i],
  ["travel", /\b(?:flight (?:confirmation|itinerary|receipt|reservation|booking|is confirmed|change|update|delay(?:ed)?|cancel(?:l?ed)?)|(?:trip|travel) (?:confirmation|itinerary|receipt)|itinerary|e-?ticket receipt|boarding pass|check[- ]in (?:is )?(?:now )?open|time to check in|check in (?:now|for your flight)|(?:hotel|room|stay) (?:reservation|booking|confirmation|is confirmed)|(?:car )?rental (?:reservation|confirmation|agreement|is confirmed|pickup)|(?:reservation|booking) (?:is )?confirmed|booking confirmation|your (?:upcoming )?(?:trip|stay|reservation|rental|booking) (?:to|at|in|is|starts|begins|details|confirmation)|upcoming (?:trip|stay|reservation)|gate change|seat assignment|train (?:ticket|reservation))/i],
  ["bill", /\b(?:invoice|your (?:\w+ )?bill\b|bill (?:is )?(?:ready|due|available)|statement (?:is )?(?:ready|available)|e-?statement|payment (?:is )?(?:due|scheduled|reminder|past due|failed|declined)|amount due|balance due|due (?:date|on|by)|autopay|past due|overdue|rent (?:is )?due|payment request)/i],
  ["renewal", /\b(?:renews? (?:on|in|soon|automatically)|will (?:auto-?)?renew|auto-?renew|renewal (?:notice|reminder|date)|(?:subscription|membership|policy|plan|domain) (?:renews|will renew|is renewing|expires|is expiring|ends)|expires (?:on|in|soon)|trial (?:ends|is ending|expires))/i],
  ["delivery", /\b(?:has shipped|have shipped|shipped\b|out for delivery|was delivered|has been delivered|delivered\b|arriving (?:today|tomorrow|on|by|soon)|on (?:its|the) way|tracking (?:number|#|info)|track your (?:package|order|shipment)|(?:scheduled for )?delivery (?:update|attempt|scheduled|exception|window|today|tomorrow)|package (?:is|was|will)|shipment)/i],
  ["account", /\b(?:action required|verify your (?:identity|account|email)|confirm your (?:account|identity)|suspicious (?:activity|sign-?in|login)|unusual (?:activity|sign-?in|login)|account (?:is )?(?:locked|suspended|on hold|restricted|will be (?:closed|suspended|deactivated))|update your (?:payment|billing) (?:method|info)|(?:card|payment method) (?:was |has been )?(?:declined|expired|expiring)|password (?:was )?(?:changed|reset requested)|unauthorized)/i],
];
const ROUTINE_ACCOUNT = /\b(?:new (?:sign-?in|login|device)|verification code|one-?time (?:code|passcode|password)|security code|sign-?in code|login code|\b\d{6}\b is your)/i;
/** Booking, order or account evidence strong enough to keep a commitment that Gmail filed under Promotions. */
const RECORD = /\b(?:confirmation (?:code|number|#)|(?:is|are|been) confirmed|order (?:#|no\.?|number)\s?\w*\d|receipt|has shipped|out for delivery|was delivered|amount due|balance due|boarding pass|tracking number)\b/i;
const SURVEY = /\b(?:how (?:was|did|would you rate)|rate your|tell us (?:about|how)|(?:take|complete) (?:a|our|this) (?:quick |short )?survey|share your feedback|review your (?:stay|trip|order|purchase))\b/i;
const EXPECTED_ALERT = /\b(?:security alert|new sign[- ]?in|third.party access)\b/i;

const OUTREACH = /\b(?:i came across (?:your|you)|(?:15|20|30)[- ]?min(?:ute)? (?:call|chat|meeting|demo)|hop on a (?:quick )?call|book a (?:time|call|demo|meeting)|schedule a (?:demo|call)|(?:our|my) (?:platform|agency|team|solution|services?|tool|software) (?:helps?|can help|could help)|i help (?:companies|founders|teams|businesses|startups)|partnership opportunit|would love to (?:connect|show you|share how)|worth a (?:chat|conversation|call)\?|following up on my (?:last|previous|earlier) (?:email|note|message)|just bumping this|are you the right person|lead generation|increase your (?:revenue|sales|pipeline)|calendly\.com)/i;
const ASK = /\?|\b(?:can|could|would|will) you\b|\bplease\b|\blet me know\b|\blmk\b|\bare you (?:free|around|available|able|coming|in|up for|ok|okay)\b|\bwhen (?:works|are you|can you|is (?:good|best))\b|\bthoughts\b|\bneed (?:you|your)\b|\bget back to me\b|\bwhat do you think\b|\bsend (?:me|over)\b|\bcall me\b|\btext me\b|\bconfirm (?:by|if|whether|that you)\b/i;

const commitment = (text: string): MailKind | undefined => KINDS.find(([, pattern]) => pattern.test(text))?.[0];
/** Single words that point at a commitment, trusted only from a sender with no list, promotion or marketing signal. */
const HINTS: [MailKind, RegExp][] = [
  ["invite", /\b(?:invite|invitation|rsvp)\b/i],
  ["travel", /\b(?:flight|hotel|itinerary|boarding|check[- ]in|reservation|booking)\b/i],
  ["bill", /\b(?:invoice|bill|payment|statement|due)\b/i],
  ["delivery", /\b(?:deliver(?:y|ed)|shipp(?:ed|ing)|tracking|package|arriving)\b/i],
];
const hint = (text: string): MailKind | undefined => HINTS.find(([, pattern]) => pattern.test(text))?.[0];

/** What one email is, whether it earns a place in Needs you, and whether a person wrote it. */
export function mailKind(mail: MailEnvelope): MailVerdict {
  const kind = classify(mail);
  return { kind, home: !NOISE.has(kind), person: kind === "person" || (kind === "invite" && personLike(mail)) };
}

/** A display name that is the sending domain's own name, like "UPS" from ups.com: a company, not a person. */
function company(name: string, domain: string): boolean {
  const compact = name.toLowerCase().replace(/\.(?:com|net|org|io|co)\b/g, "").replace(/[^a-z0-9]/g, "");
  const labels = domain.split(".").slice(0, -1);
  return compact.length > 1 && labels.some((label) => label.replace(/[^a-z0-9]/g, "") === compact);
}

function personLike(mail: MailEnvelope): boolean {
  const address = (mail.from.handle ?? "").toLowerCase();
  const [local = "", domain = ""] = address.split("@");
  const labels = new Set(mail.labels ?? []);
  const headers = mail.headers ?? new Map<string, string>();
  const bulk = headers.has("list-unsubscribe") || headers.has("list-id") || /^(?:bulk|list|junk)(?:\s|;|$)/i.test(headers.get("precedence")?.trim() ?? "")
    || (headers.has("auto-submitted") && !/^no\s*(?:;|$)/i.test(headers.get("auto-submitted")!.trim()));
  if (!address || bulk || !humanMailSender({ name: mail.from.name, handle: address }) || marketingAddress(address, labels.has("CATEGORY_PROMOTIONS"))) return false;
  if (ROLE_LOCAL.test(local) || NOTIFY_LOCAL.test(local) || BOT_DOMAIN.test(domain) || NEWSLETTER_DOMAIN.test(domain)) return false;
  if (BRAND_NAME.test(mail.from.name) || SENDING_DOMAIN.test(domain) || company(mail.from.name, domain)) return false;
  if (!mail.known && ["CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL", "CATEGORY_FORUMS"].some((label) => labels.has(label))) return false;
  return true;
}

function classify(mail: MailEnvelope): MailKind {
  const subject = mail.subject.replace(/\s+/g, " ").trim();
  const body = ownMail(mail.text).slice(0, 1500);
  const address = (mail.from.handle ?? "").toLowerCase();
  const [local = "", domain = ""] = address.split("@");
  const labels = new Set(mail.labels ?? []);
  const headers = mail.headers ?? new Map<string, string>();
  const person = personLike(mail);

  if (EXPECTED_ALERT.test(subject) && /\b(?:composio|remy)\b/i.test(subject + " " + body)) return "notification";
  if (person) {
    if (mail.known) return commitment(subject) && !ASK.test(body) ? commitment(subject)! : commitment(subject) === "invite" ? "invite" : "person";
    if (OUTREACH.test(subject + "\n" + body)) return "outreach";
    if (PROMO.test(subject) && PROMO_BODY.test(body)) return "promotion";
    const found = commitment(subject);
    if (found && (found === "invite" || !ASK.test(body))) return found;
    return "person";
  }

  if (NEWSLETTER_DOMAIN.test(domain) || /(?:^|\.)(?:digest|newsletters?)\./.test(domain) || NEWSLETTER_SENDER.test(mail.from.name)) return "newsletter";
  if (PROMO.test(subject)) return "promotion";
  if (ROUTINE_ACCOUNT.test(subject)) return "notification";
  if (SURVEY.test(subject)) return "notification";
  const promoted = labels.has("CATEGORY_PROMOTIONS") || PROMO_BODY.test(body);
  const found = commitment(subject) ?? (promoted ? undefined : commitment(body.slice(0, 400)));
  if (found && (!labels.has("CATEGORY_PROMOTIONS") || RECORD.test(subject + "\n" + body))) return found;
  const listed = headers.has("list-unsubscribe") || headers.has("list-id") || /^(?:bulk|list)(?:\s|;|$)/i.test(headers.get("precedence")?.trim() ?? "");
  const hinted = promoted || listed || MARKETING_LOCAL.test(local) || BOT_DOMAIN.test(domain) ? undefined : hint(subject) ?? hint(body.slice(0, 400));
  if (hinted) return hinted;
  if (BOT_DOMAIN.test(domain) || labels.has("CATEGORY_SOCIAL")) return "notification";
  if (NEWSLETTER_DOMAIN.test(domain) || NEWSLETTER.test(subject) || labels.has("CATEGORY_FORUMS") || headers.has("list-id")) return "newsletter";
  if (labels.has("CATEGORY_PROMOTIONS") || MARKETING_LOCAL.test(local) || PROMO_BODY.test(body) || headers.has("list-unsubscribe")) return "promotion";
  if (OUTREACH.test(subject + "\n" + body)) return "outreach";
  return "notification";
}

/** mailKind for a Gmail message as GMAIL_FETCH_EMAILS returns it. */
export function gmailMailKind(message: Record<string, any>, from: { name: string; handle?: string }, known = false): MailVerdict {
  return mailKind({ from, subject: String(message.subject ?? ""), text: String(message.messageText || message.preview?.body || ""),
    labels: gmailLabels(message), headers: gmailHeaders(message), known });
}
