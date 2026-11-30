import { actionHash, type ApprovalKeys } from "./approval-keys.ts";
import { ACCOUNT, OWNER } from "./homes.ts";

export function remoteYesHome(list: string | undefined, home: string | undefined, now = Date.now()): boolean {
  if (!list || !home || (home !== OWNER && !ACCOUNT.test(home))) return false;
  const entries = list.split(",").map((entry) => entry.trim().split("@")).filter(([id]) => id.trim() === home);
  if (entries.length !== 1) return false;
  const entry = entries[0];
  if (entry.length !== 2) return false;
  const date = entry[1].trim();
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date)) return false;
  const expiry = Date.parse(date + "T00:00:00Z");
  return Number.isFinite(expiry) && new Date(expiry).toISOString().slice(0, 10) === date && now < expiry;
}

/**
 * The brain's part of a yes for a step another device asked for (remote-yes v3, docs/node-protocol.md). An ordinary
 * consequential step is approved by a tap or voice yes on the requester; JARA-165's relay owns that. Buying or paying
 * needs the requester's approval key (Face ID, Touch ID or Windows Hello): its signature over this confirm and the
 * action's hash. Either way the yes is bound to the action hash, recomputed from what the brain will forward.
 */

/**
 * A held remote step as the relay keeps it: `args` exactly as forwarded, `prompt` exactly as shown, `said` the
 * consequence label the target's `asking` carried (`kind`), and `overLimit` when the requester is past
 * REMOTE_CONSEQUENTIAL_PER_HOUR, which puts every step in the pay tier.
 */
export interface RemoteStep {
  confirm: string;
  requester: string;
  target: string;
  home: string;
  tool: string;
  args: Record<string, unknown>;
  prompt: string;
  expires: number;
  said?: string;
  overLimit?: boolean;
  /** The target's front app (name or bundle id) and the page's host, as its `asking` reported them. */
  app?: string;
  host?: string;
}
/** What `remoteConfirm` added to the confirm, which the relay keeps on the step and passes back to `remoteYes`. */
export interface RemoteFields { action: string; approval?: { nonce: string; expires: number; target: string; action: string } }

/**
 * The pay tier fails closed (JARA-116 P-1): a false positive only asks for Face ID, Touch ID or Hello, so anything that
 * might move money is in it. The consequence labels a target may send that keep a step out of it; a missing or unknown
 * label puts the step in.
 */
const NOT_PAY = new Set(["send", "delete", "other"]);
/** Toolkits that move money: payments, banking, crypto, commerce, travel booking, rides and delivery. Every action counts. */
const MONEY_TOOLKIT = /(^|_)(STRIPE|PAYPAL|SQUARE|SQUAREUP|VENMO|CASHAPP|CASH_APP|ZELLE|WISE|REVOLUT|MONZO|PLAID|BRAINTREE|ADYEN|RAZORPAY|PADDLE|CHARGEBEE|RECURLY|LEMON_?SQUEEZY|GUMROAD|KLARNA|AFFIRM|BREX|RAMP|MERCURY|CHIME|QUICKBOOKS|XERO|COINBASE|KRAKEN|BINANCE|ROBINHOOD|ALPACA|ETORO|ETRADE|WEBULL|SCHWAB|METAMASK|GUSTO|PATREON|GOOGLEADS|GOOGLE_ADS|FACEBOOKADS|FACEBOOK_ADS|METAADS|META_ADS|LINKEDINADS|TIKTOKADS|AMAZONADS|SHOPIFY|AMAZON|EBAY|ETSY|WALMART|TARGET|BESTBUY|INSTACART|DOORDASH|UBER|UBEREATS|UBER_EATS|LYFT|GRUBHUB|POSTMATES|DELIVEROO|OPENTABLE|RESY|AIRBNB|EXPEDIA|BOOKING|BOOKING_COM|KAYAK|SKYSCANNER|HOTELS|TICKETMASTER|EVENTBRITE|STUBHUB|SEATGEEK|FANDANGO)(_|$)/i;
/** Words in a tool's name that buy, pay, book or bill, in any app. */
const PAY_TOOL = /(^|_)(PAY|PAYS|PAYMENT|PAYMENTS|PAYOUT|PAYOUTS|PURCHASE|CHECKOUT|BUY|ORDER|ORDERS|SUBSCRIBE|SUBSCRIPTION|SUBSCRIPTIONS|BILL|BILLS|BILLING|INVOICE|INVOICES|CHARGE|CHARGES|REFUND|REFUNDS|TRANSFER|TRANSFERS|WITHDRAW|WITHDRAWAL|DEPOSIT|SEND_MONEY|SEND_CRYPTO|CRYPTO|MONEY|FUND|FUNDS|PAYROLL|TRADE|TRADES|SELL|SPONSOR|SPONSORS|SPONSORSHIP|SPONSORSHIPS|PLEDGE|PLEDGES|GIFT|GIFTS|GIFT_CARD|AD|ADS|BUDGET|BUDGETS|TIP|TIPS|DONATE|DONATION|BOOK|BOOKING|RESERVE|RESERVATION|RENEW|RENEWAL|UPGRADE|BID|RENT|TOPUP|TOP_UP|RIDE|DELIVERY|CART)(_|$)/i;
/** The same, and the money apps, in the question shown or the action's arguments. */
const PAY_WORDS = /\b(pay|pays|paid|payment|payout|amount|price|prices|total|subtotal|cost|fee|fees|fare|card number|credit card|debit card|cvv|cvc|buy|purchase|checkout|check out|order|subscribe|subscription|billing|invoice|charge|refund|transfer|withdraw|deposit|tip|donate|donation|book|booking|reserve|reservation|renew|renewal|upgrade|bid|rent|top up|send money|crypto|bitcoin|wallet|venmo|zelle|paypal|cash app|apple pay|google pay)\b/i;
/** Buy and pay words in other languages: Latin-script ones as whole words, the rest as they're written. */
const PAY_WORDS_LATIN = /(?<!\p{L})(kaufen|kauf|jetzt kaufen|bezahlen|zahlen|bestellen|buchen|abonnieren|comprar|compra|pagar|pago|pedido|reservar|suscribir|suscribirse|acheter|achat|payer|paiement|commander|commande|réserver|abonner|acquista|acquistare|pagare|pagamento|ordina|prenota|abbonati|kopen|betalen|bestellen|reserveren|assinar|zakup|kupić|zapłać|zamów|sat[ıi]n al|öde|sipariş|mua|thanh toán|đặt hàng|beli|bayar|pesan)(?!\p{L})/iu;
const PAY_WORDS_OTHER = /(購入|買う|支払|注文|予約|購読|购买|購買|买|支付|付款|下单|下單|预订|預訂|订阅|구매|결제|주문|예약|구독|купить|покупк|оплат|заказ|подписк|खरीद|भुगतान|ऑर्डर|اشتر|شراء|ادفع|دفع|اطلب|ซื้อ|ชำระ|สั่งซื้อ|קנה|לשלם|הזמן)/iu;
/** Stores and money apps: in the question or the args, or as the target's front app or page host, a press there can buy. */
const STORES = /(?<![\p{L}\p{N}])(amazon|ebay|etsy|walmart|target\.com|best ?buy|costco|aliexpress|alibaba|temu|shein|wayfair|ikea|apple store|app ?store|apps\.apple\.com|itunes|google play|play store|play\.google\.com|steam|steampowered|epic games|epicgames|playstation store|xbox store|microsoft store|nintendo eshop|gog|humble bundle|shopify|myshopify|instacart|doordash|uber ?eats|grubhub|deliveroo|postmates|airbnb|expedia|booking\.com|hotels\.com|kayak|priceline|skyscanner|ticketmaster|stubhub|seatgeek|eventbrite|fandango|stripe|paypal|venmo|cash ?app|coinbase|binance|kraken|robinhood|zelle)(?![\p{L}\p{N}])/iu;
/** A currency symbol or code anywhere, an amount in a currency's name, or a card number. */
const CURRENCY = /[$€£¥₹₩₽₺₪฿₿¢]|(?<![\d,])\d[\d,]*(?:\.\d+)?\s?(?:usd|eur|gbp|cad|aud|jpy|inr|mxn|chf|dollars?|bucks|euros?|pounds?|yen|rupees?|btc|eth|usdc|usdt|sats?)\b|\b(?:usd|eur|gbp|cad|aud|jpy|inr|mxn|chf|btc|eth|usdc|usdt)\b|\b(?:\d[ -]?){13,19}\b/i;

/** A tool's name as the tool patterns read it: no device prefix, camelCase and kebab-case as snake_case. */
const slug = (tool: string) => tool.replace(/^[a-z0-9]+__/i, "").replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_");

const NATIVE_APPS = new Set([
  "mail", "com.apple.mail", "mail.exe", "outlook.exe",
  "finder", "com.apple.finder", "explorer.exe",
  "notes", "com.apple.notes", "textedit", "com.apple.textedit", "notepad.exe",
  "terminal", "com.apple.terminal", "windowsterminal.exe",
]);
const SCREEN_INPUT = /^(computer|click|double_click|type_text|set_value|press_key|hotkey|invoke_menu|run_steps)$/i;
const MAIL_HOSTS = new Set(["mail.google.com", "outlook.live.com", "outlook.office.com", "outlook.office365.com"]);

/** Whether a remote step is in the pay tier, so its yes needs the approval key. The target can raise the tier but never lower it. */
export function pays(step: Pick<RemoteStep, "tool" | "args" | "prompt" | "said" | "overLimit" | "app" | "host">, awaitingContext = false): boolean {
  if (step.overLimit === true || step.said === undefined || !NOT_PAY.has(step.said)) return true;
  const tool = slug(step.tool);
  const host = (step.host ?? "").toLowerCase().replace(/\.$/, "");
  const native = !host && NATIVE_APPS.has((step.app ?? "").normalize("NFKC").trim().toLowerCase());
  const webmail = step.said === "send" && MAIL_HOSTS.has(host);
  if (!awaitingContext && SCREEN_INPUT.test(tool) && !native && !webmail) return true;
  let args: string;
  try {
    args = JSON.stringify(step.args) ?? "";
  } catch {
    return true;
  }
  const raw = `${step.prompt}\n${args}\n${step.app ?? ""}\n${step.host ?? ""}`.normalize("NFKC");
  const text = `${raw}\n${raw.replace(/([a-z])([A-Z])/g, "$1 $2")}`;
  return MONEY_TOOLKIT.test(tool) || PAY_TOOL.test(tool) || [PAY_WORDS, PAY_WORDS_LATIN, PAY_WORDS_OTHER, STORES, CURRENCY].some((words) => words.test(text));
}

/** Composio tools that send, post or invite, and those that delete, archive or remove. Everything else unmapped is pay. */
const SEND_TOOL = /(^|_)(SEND|REPLY|POST|INVITE|FORWARD|SHARE|PUBLISH|TWEET|RETWEET|COMMENT|MESSAGE|RSVP)(_|$)/i;
const DELETE_TOOL = /(^|_)(DELETE|ARCHIVE|REMOVE|TRASH)(_|$)/i;
const OTHER_TOOL = /(^|_)(CREATE|UPDATE|ADD|EDIT|MOVE|RENAME|LABEL|MARK|STAR|PIN|SCHEDULE|ACCEPT|DECLINE|APPEND|INSERT)(_|$)/i;
/** Cloud platforms that bill for what they create, launch or deploy: every action there but a delete is pay. */
const CLOUD_TOOLKIT = /(^|_)(AWS|AMAZON_WEB_SERVICES|GCP|GOOGLE_CLOUD|GOOGLECLOUD|AZURE|VERCEL|NETLIFY|CLOUDFLARE|HEROKU|DIGITALOCEAN|DIGITAL_OCEAN|RENDER|RAILWAY|FLY|FLYIO|LINODE|VULTR|HETZNER|SUPABASE|FIREBASE|MONGODB_ATLAS|SNOWFLAKE|DATABRICKS|OPENAI|ANTHROPIC|REPLICATE|TWILIO)(_|$)/i;

/**
 * The consequence label the brain gives its own cloud step (a Composio tool run for another device's request), which no
 * target labels (JARA-116 R-3): money, commerce, booking, ride and subscription toolkits and pay words are pay, then
 * delete, archive and remove are delete, any other action on a cloud platform that bills is pay, send, reply, post and
 * invite are send, ordinary writes are other, and any tool the map doesn't name is pay. Pass it as the step's `said`.
 */
export function cloudLabel(name: string): "pay" | "send" | "delete" | "other" {
  const tool = slug(name.replace(/__/g, "_"));
  if (MONEY_TOOLKIT.test(tool) || PAY_TOOL.test(tool)) return "pay";
  if (DELETE_TOOL.test(tool)) return "delete";
  if (CLOUD_TOOLKIT.test(tool)) return "pay";
  if (SEND_TOOL.test(tool)) return "send";
  return OTHER_TOOL.test(tool) ? "other" : "pay";
}

const TAP_EFFECT = /(^|_)(PAY|BUY|PURCHASE|ACCOUNT|SECURITY|AUTH|PASSWORD|PASSKEY|PERMISSIONS?|ACCESS_TOKEN|API_KEY|MEMBERS?|ROLES?|INVITE|SHARE|SHARING|SHARED_LINK|PUBLIC_LINK|TRANSFER|DELETE|CANCEL|CANCELLED|CANCELED|TRASH|REMOVE|REVOKE|GRANT|ERASE|DESTROY|PURGE|WIPE|EMPTY|UNINSTALL|DEACTIVATE|DISABLE|TERMINATE|BAN|KICK|TOKEN|OAUTH|SECRET|COLLABORATORS?|COLLABORATIONS?|OWNER|ADMIN|VISIBILITY|WEBHOOK|DEPLOY_KEY|SSH_KEY|GPG_KEY|DELEGATES?|FORWARDING|FILTERS?)(_|$)/i;
const TAP_FIELD = /^(account_status|security|password|passkey|api_key|access_token|permissions?|permission_overwrites|permission_type|permission_role|roles?|role_ids?|assigned_roles|members?|collaborators?|visibility|privacy|access_level|shared_with|share_link|shared_link|shared_link_access|sharing_link|link_access|link_scope|sharing_scope|cancel|canceled|cancelled|delete|deleted)$/i;
const ACCESS_TOGGLE = /^(share|public|is_public|is_private|public_link|public_access|anyone_with_link|allow_file_discovery|writers_can_share)$/i;
export const CALENDAR_CREATE = /^(GOOGLECALENDAR_CREATE_EVENT|OUTLOOK_CALENDAR_CREATE_EVENT)$/i;
const CALENDAR_ACCESS_FIELD = /^guests?_can(?:_|$)|(?:^|_)(?:acls?|access_control|permissions?|visibility|sensitivity|hide_attendees|anyone_can_add_self)(?:_|$)/i;
const OUTLOOK_EVENT_EDIT = /^OUTLOOK(?=.*_(?:PATCH|UPDATE)(?:_|$))(?=.*_EVENT(?:_|$))_/i;
const GITHUB_REPO_WRITE = /^GITHUB(?=.*_(?:CREATE|UPDATE|PATCH|EDIT)(?:_|$))(?=.*_REPO(?:SITORY)?(?:_|$))_/i;
const GITHUB_REPO_ACCESS_FIELD = /(^|_)(private|archived|secret_scanning|push_protection|advanced_security|dependabot|vulnerability_alerts|security_and_analysis)(_|$)/i;
const GITHUB_ORG_ACCESS_FIELD = /^(?:members_(?:can|allowed)_|default_repository_permission$|two_factor_|dependency_graph_)/i;
const DRIVE_FILE_WRITE = /^GOOGLEDRIVE_(?:COPY_FILE_ADVANCED|CREATE_SHORTCUT_TO_FILE|UPDATE_FILE_METADATA_PATCH|UPDATE_FILE_PUT|UPLOAD_UPDATE_FILE)$/;
const DRIVE_ACCESS_FIELD = /^(?:add_parents|remove_parents|ignore_default_visibility|copy_requires_writer_permission|viewers_can_copy_content|content_restrictions|download_restrictions)$/i;
const GMAIL_LABEL_WRITE = /^GMAIL_(?:ADD_LABEL_TO_EMAIL|BATCH_MODIFY_MESSAGES|MODIFY_THREAD_LABELS)$/;
const CREATE_SHARING_LINK = /^(?:ONE_DRIVE|EGNYTE)_CREATE_LINK$/i;
const EFFECT_FIELD = /^(action|effect|operation|state|state_id|status|status_id|intent)$/i;
const SLACK_ARCHIVE = /^SLACK_(?!.*UNARCHIVE)(?:[A-Z0-9]+_)*ARCHIVE(?:_|$)/i;
const NOTION_TRASH_FIELDS = new Map([
  ["NOTION_UPDATE_PAGE", /^(archived|in_trash)$/i],
  ["NOTION_UPDATE_ROW_DATABASE", /^delete_row$/i],
  ["NOTION_REPLACE_PAGE_CONTENT", /^archive_existing_children$/i],
]);
const TAP_TOOLS = new Set([
  "ASANA_APPROVE_ACCESS_REQUEST", "ASANA_ADD_USER_TO_WORKSPACE", "ASANA_CREATE_MEMBERSHIP", "ASANA_UPDATE_MEMBERSHIP",
  "GMAIL_UPDATE_IMAP_SETTINGS", "GMAIL_UPDATE_POP_SETTINGS",
  "GOOGLECALENDAR_ACL_INSERT", "GOOGLECALENDAR_ACL_PATCH", "GOOGLECALENDAR_ACL_UPDATE", "GOOGLECALENDAR_CLEAR_CALENDAR",
  "GOOGLEDRIVE_ADD_PARENT", "GOOGLEDRIVE_INSERT_CHILD", "GOOGLEDRIVE_MOVE_FILE", "GOOGLEDRIVE_CLEAR_SPREADSHEET_VALUES",
  "GOOGLETASKS_CLEAR_TASKS",
  "OUTLOOK_CREATE_EMAIL_RULE", "OUTLOOK_UPDATE_EMAIL_RULE", "OUTLOOK_CREATE_MAIL_FOLDER_MESSAGE_RULE", "OUTLOOK_UPDATE_USER_MAIL_FOLDER_MESSAGE_RULE",
  "SLACK_ADD_ENTERPRISE_USER_TO_WORKSPACE", "SLACK_SET_WORKSPACES_FOR_CHANNEL", "SLACK_DELETES_A_MESSAGE_FROM_A_CHAT",
  "GITHUB_ADD_APP_ACCESS_RESTRICTIONS", "GITHUB_SET_APP_ACCESS_RESTRICTIONS", "GITHUB_ADD_TEAM_ACCESS_RESTRICTIONS",
  "GITHUB_SET_TEAM_ACCESS_RESTRICTIONS", "GITHUB_ADD_USER_ACCESS_RESTRICTIONS", "GITHUB_SET_USER_ACCESS_RESTRICTIONS",
  "GITHUB_ADD_OR_UPDATE_TEAM_MEMBERSHIP_FOR_USER", "GITHUB_ADD_SELECTED_REPOSITORY_TO_ORGANIZATION_VARIABLE",
  "GITHUB_ADD_USERS_TO_CODESPACES_ACCESS_FOR_ORGANIZATION", "GITHUB_MANAGE_ACCESS_CONTROL_FOR_ORGANIZATION_CODESPACES",
  "GITHUB_BLOCK_USER", "GITHUB_BLOCK_USER_FROM_ORGANIZATION", "GITHUB_UNBLOCK_A_USER", "GITHUB_UNBLOCK_USER_FROM_ORGANIZATION",
  "GITHUB_LOCK_AN_ISSUE", "GITHUB_UNLOCK_AN_ISSUE", "GITHUB_CLEAR_REPOSITORY_CACHE_BY_KEY",
  "GITHUB_ADD_STATUS_CHECK_CONTEXTS", "GITHUB_SET_STATUS_CHECK_CONTEXTS", "GITHUB_CREATE_COMMIT_SIGNATURE_PROTECTION",
  "GITHUB_SET_ADMIN_BRANCH_PROTECTION", "GITHUB_UPDATE_BRANCH_PROTECTION", "GITHUB_UPDATE_PULL_REQUEST_REVIEW_PROTECTION",
  "GITHUB_CREATE_A_REPOSITORY_RULESET", "GITHUB_UPDATE_A_REPOSITORY_RULESET", "GITHUB_ENABLE_PRIVATE_VULN_REPORTING_FOR_REPO",
  "GITHUB_SET_INTERACTION_RESTRICTIONS_FOR_AN_ORGANIZATION", "GITHUB_SET_INTERACTION_RESTRICTIONS_FOR_A_REPOSITORY",
  "GITHUB_SET_INTERACTION_RESTRICTIONS_FOR_YOUR_PUBLIC_REPOS", "GITHUB_CREATE_OR_UPDATE_AN_ENVIRONMENT",
  "GITHUB_CREATE_DEPLOYMENT_PROTECTION_RULE", "GITHUB_CREATE_A_DEPLOYMENT_BRANCH_POLICY", "GITHUB_UPDATE_A_DEPLOYMENT_BRANCH_POLICY",
  "GITHUB_CREATE_A_GITHUB_PAGES_SITE", "GITHUB_CREATE_OR_UPDATE_GITHUB_PAGES_SITE", "GITHUB_UPDATE_RESOURCE_ACCESS_WITH_TOKENS",
]);
const NAMED_SENDS = new Set([
  "GMAIL_SEND_EMAIL", "GMAIL_REPLY_TO_THREAD", "GMAIL_FORWARD_MESSAGE", "GMAIL_SEND_DRAFT",
  "OUTLOOK_SEND_EMAIL", "OUTLOOK_REPLY_EMAIL", "OUTLOOK_REPLY_ALL", "OUTLOOK_FORWARD_MESSAGE", "OUTLOOK_SEND_DRAFT",
  "SLACK_SEND_MESSAGE", "SLACK_CHAT_POST_MESSAGE", "DISCORDBOT_CREATE_MESSAGE",
  "GITHUB_CREATE_AN_ISSUE_COMMENT", "GITHUB_CREATE_A_COMMIT_COMMENT", "GITHUB_CREATE_A_REVIEW_COMMENT_FOR_A_PULL_REQUEST",
  "GOOGLEDRIVE_CREATE_COMMENT", "LINEAR_CREATE_LINEAR_COMMENT", "NOTION_CREATE_COMMENT",
]);
const protectedEffect = (name: string) => TAP_EFFECT.test(name) || PAY_TOOL.test(name);

export function tapEffect(tool: string, args: Record<string, unknown>): boolean {
  const name = slug(tool);
  if (TAP_TOOLS.has(name) || protectedEffect(name) || MONEY_TOOLKIT.test(name) || CLOUD_TOOLKIT.test(name) || CREATE_SHARING_LINK.test(name)) return true;
  if (SLACK_ARCHIVE.test(name) || (name === "NOTION_ARCHIVE_NOTION_PAGE" && args.archive !== false)) return true;
  if ((name === "GITHUB_COMMIT_MULTIPLE_FILES" && (args.force === true || (Array.isArray(args.deletes) && args.deletes.length > 0)))
    || (name === "GITHUB_UPDATE_A_REFERENCE" && args.force === true)) return true;
  const replacesGuests = /^GOOGLECALENDAR_(PATCH|UPDATE)_EVENT$/i.test(name) || OUTLOOK_EVENT_EDIT.test(name);
  const calendarBatch = name === "GOOGLECALENDAR_BATCH_EVENTS";
  const calendarWrite = replacesGuests || calendarBatch || name === "GOOGLECALENDAR_EVENTS_IMPORT" || CALENDAR_CREATE.test(name);
  const repoWrite = GITHUB_REPO_WRITE.test(name);
  const orgWrite = name === "GITHUB_UPDATE_AN_ORGANIZATION";
  const driveFileWrite = DRIVE_FILE_WRITE.test(name);
  const gmailLabelWrite = GMAIL_LABEL_WRITE.test(name);
  const notionTrash = NOTION_TRASH_FIELDS.get(name);
  const nested = [args];
  while (nested.length) {
    const fields = nested.pop()!;
    for (const [key, value] of Object.entries(fields)) {
      const field = slug(key);
      if (fields === args && name === "DISCORDBOT_CREATE_MESSAGE" && field.toLowerCase() === "allowed_mentions") continue;
      if (fields === args && value === true && notionTrash?.test(field)) return true;
      if (calendarWrite && value !== undefined && CALENDAR_ACCESS_FIELD.test(field)) return true;
      if (repoWrite && (GITHUB_REPO_ACCESS_FIELD.test(field) || (/^delete_branch_on_merge$/i.test(field) && value === true)
        || (/^team_id$/i.test(field) && value != null))) return true;
      if (orgWrite && (GITHUB_REPO_ACCESS_FIELD.test(field) || GITHUB_ORG_ACCESS_FIELD.test(field))) return true;
      if ((driveFileWrite && value !== undefined && (DRIVE_ACCESS_FIELD.test(field) || (value === true && /^trashed$/i.test(field))))
        || (calendarBatch && /^method$/i.test(field) && typeof value === "string" && protectedEffect(slug(value)))
        || (value === null && /^shared_link$/i.test(field))) return true;
      if (gmailLabelWrite && /^add_label_ids$/i.test(field) && Array.isArray(value) && value.includes("TRASH")) return true;
      if (fields === args && value !== undefined && (
        (/^LINEAR_(?:CREATE|UPDATE)_TEAM$/.test(name) && /^private$/i.test(field))
        || (/^SPOTIFY_(?:CREATE_PLAYLIST|CHANGE_PLAYLIST_DETAILS)$/.test(name) && /^collaborative$/i.test(field))
        || (/^GOOGLEDRIVE_UPDATE_(?:TEAM_)?DRIVE$/.test(name) && /^restrictions$/i.test(field))
        || (name === "GOOGLEDRIVE_UPDATE_FILE_PROPERTY" && /^property_visibility$/i.test(field))
        || (name === "ASANA_UPDATE_PROJECT" && /^owner$/i.test(field))
        || (value === false && /^GITHUB_CREATE_A_CODESPACE_(?:FROM_A_PULL_REQUEST|IN_A_REPOSITORY)$/.test(name)
          && /^multi_repo_permissions_opt_out$/i.test(field))
        || (name === "GITHUB_CREATE_A_DISCUSSION" && /^private$/i.test(field)))) return true;
      if (value == null) continue;
      if (ACCESS_TOGGLE.test(field)) return true;
      if (value === false) continue;
      if ((replacesGuests && /^attendees(?:_info)?$/i.test(field) && Array.isArray(value)) || TAP_FIELD.test(field) || (EFFECT_FIELD.test(field)
        && (Array.isArray(value) ? value : [value]).some((item) => typeof item === "string" && protectedEffect(slug(item))))) return true;
      if (typeof value === "object") nested.push(value as Record<string, unknown>);
    }
  }
  return false;
}

export function remoteSendEffect(tool: string): boolean {
  return NAMED_SENDS.has(tool);
}

export function remoteSpoken(step: RemoteStep): boolean {
  return step.said === "send" && !pays(step) && !tapEffect(step.tool, step.args) && (remoteSendEffect(step.tool)
    || (SCREEN_INPUT.test(slug(step.tool)) && /^(?:[^:\n]+:\s*)?(?:Pressing [“"])?(?:send|reply|post|forward|publish)\b/i.test(step.prompt)));
}

/** The fields a remote confirm carries: the action's hash, and for the pay tier a single-use approve nonce good until the confirm expires. */
export async function remoteConfirm(approvals: ApprovalKeys, step: RemoteStep, now = Date.now()): Promise<RemoteFields> {
  const action = await actionHash(step);
  if (!pays(step) || !approvals.trusted(step.requester, step.home)) return { action };
  const issued = approvals.nonce(step.requester, "approve", Math.max(step.expires - now, 0), now);
  return issued ? { action, approval: { nonce: issued.nonce, expires: step.expires, target: step.target, action } } : { action };
}

export type RemoteYes = "ok" | "approval_key_required" | "refused";

/**
 * Whether a yes may release a held remote step. The action is recomputed from the step the brain holds and must match
 * what its confirm showed. A pay-tier step also needs the requester's trusted approval key to sign the brain's own
 * nonce, expiry, target and action (never the client's). `enabled` is APPROVAL_KEYS: off, every pay-tier step is refused.
 */
export async function remoteYes(approvals: ApprovalKeys, step: RemoteStep & RemoteFields, signature: unknown, enabled: boolean, now = Date.now()): Promise<RemoteYes> {
  if (step.expires < now || (await Promise.resolve(step).then(actionHash).catch(() => null)) !== step.action) return "refused";
  if (!pays(step)) return "ok";
  if (!enabled || !approvals.trusted(step.requester, step.home)) return "approval_key_required";
  if (!step.approval || step.approval.action !== step.action || step.approval.target !== step.target || step.approval.expires !== step.expires) return "refused";
  const approved = await approvals.approve(step.requester, step.home, { confirm: step.confirm, nonce: step.approval.nonce, target: step.target, expires: step.expires, action: step.action, signature }, now);
  return approved ? "ok" : "refused";
}
