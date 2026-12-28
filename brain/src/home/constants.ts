import type { Attachment } from "./types.ts";

export const CLOUD_TARGET = "0".repeat(64);

export const HALF_HEARD = "I may not have heard all of that, so I didn't stop anything. Say it again if you meant it.";

export const LEGACY_PROTECTED_WORDING = /\b(?:pay|payment|purchase|buy|order|checkout|check out|transfer|tip|subscribe|subscription|unsubscribe|cancel|withdraw|donate|delete[ds]?|remove|trash|erase[ds]?|reset|(?:sign|log)[\s\p{Pd}]*(?:in|out)|password|passcode|passkey|two[\s\p{Pd}]+factor|2fa|account|security|permissions?|approve|approval|allow|firewall|filevault|is (?:this|it) you|verify it['’]?s you|enter the number|unlock|disarm|it['’]?s me|clear all|send money|spends money|changes your account|deletes or erases something|gives an app new access|grants? access|restarts or shuts down your Mac|unsaved changes|on a screen showing a payment or order|a delete|a sign[\s\p{Pd}]+in approval)\b/iu;
export const LEGACY_TAP_LEAD = /^(?:Tap what looks like Send\b|Tap the unlabel(?:l)?ed button\b|Tap “(?:continue|next|done|ok|okay|yes|go|agree|got it|→|›|>)” on your iPhone\b|I'm about to (?:press something|drop that on something) on screen I can't name for sure\b|“[\s\S]*” runs as a program on this Mac\.|Run (?:this(?: script)?|the script) in\b|Press Return in [\s\S]+\? I can't read the command it would run\.|That key in [\s\S]+ could submit it, and I couldn't check what it would submit\.|Turning (?:Wi-Fi|Bluetooth) off\b)/iu;
export const LEGACY_COPIED_ADDRESS = /^Open [\s\S]+ with what you copied in its address\?/u;
export const LEGACY_TAP_TOOLS = new Set(["delete_event", "run_shortcut", "phone_swipe", "phone_drag", "tv_setup", "tv_open", "tv_key", "tv_type"]);

export const CLARIFICATION_CAPABILITY = "clarification-reply-v1";
export const VOICE_CONFIRMATION_CAPABILITY = "voice.confirmation.v1";

export const RECEIPT_FRAMES = new Set<string>(["request.reserve", "request.status", "request.stop", "request.result_ack"]);

export const WINDOW_LAYOUT_CAPABILITY = "window.layout.v1";
export const MAIL_ACTIONS_CAPABILITY = "mail.actions.v1";
export const CONSENT_TIERS_CAPABILITY = "consent.tiers.v1";
export const TYPING_VERIFY_CAPABILITY = "typing.verify.v1";
export const RECEIPTS_REQUIRED_REFUSAL = "That request wasn't sent: this connection can't confirm requests.";
export const TYPING_UNCONFIRMED = "I couldn't confirm the text landed, so I didn't type again.";
export const TYPING_READBACK: Record<string, string> = {
  typing_twice: "Your words show up twice in the field, so I stopped and didn't type again.",
  typing_altered: "The field changed but doesn't show exactly your words, so I stopped and didn't type again.",
};
export const TYPING_COPIES = new Set([TYPING_UNCONFIRMED, ...Object.values(TYPING_READBACK)]);

export const APP_ONLY = {
  appOnly: true, screen: false, share: undefined, remote: false, remoteRequester: false, phone: false, tv: false, tvPaired: undefined,
  windowLayout: false, remyViews: false, typingVerify: false, clarificationReplies: false, voiceConfirmations: false,
  localSpeech: false, itemSpeech: false, offerAlerts: false,
} satisfies Partial<Attachment>;

export const SEND_HINTS = ["message", "send"];

export const HISTORY_ITEMS = 30;

/** How long an invite stays away when Google didn't say his yes landed; then the next read shows whether it did. */
export const UNCONFIRMED_HIDE_MS = 5 * 60 * 1000;
/** The conversation is dropped an hour after the last request. */
export const HISTORY_TTL_MS = 60 * 60 * 1000;
export const CALL_TIMEOUT_MS = 30_000;
// Verified against Cua Driver 0.86.0 (cua-driver-rs-v0.86.0, nodes/mac/ThirdParty/Cua/pin.json).
// Re-verify this list against the driver source whenever that pin changes.
export const CUA_PRE_DISPATCH_REFUSALS = new Set([
  // platform-macos/src/tools/type_text.rs:159–168,868–938 and cua-driver-core/src/background_input.rs:235–264: exact-window gate before input.
  "type_text:window_not_found",
  // cua-driver-core/src/os_backend/input.rs:81–92,132–141 and snapshot_store.rs:997–1034: resolve the snapshot before input.
  "type_text:stale_element_token",
]);
export const CUA_INSPECT_BEFORE_RETRY = "Inspect the target before retrying.";

/** How long a device that runs a step may hold its call while it asks the person there for a yes. */
export const ASKING_MS = 5 * 60 * 1000;
/** How long a run waits for another run to finish in the app it needs, and how often it looks. */
export const APP_WAIT_MS = 3 * 60 * 1000;
export const APP_POLL_MS = 1000;
/** Steps that act on whatever has focus or sits at a point in an app: after another run worked there, they need a fresh look, not a replay. */
export const WHERE_IT_IS = new Set(["click", "double_click", "right_click", "type_text", "press_key", "hotkey", "scroll", "set_value", "invoke_menu", "drag"]);
export const NODE_TOOLS = "nodeTools";

/** The installs that have connected to this home, so a new one is announced to the devices already here. */
export const NODES_SEEN = "nodesSeen";
/** The runners connected through the gate (src/runner-gate.ts). */
export const RUNNERS_CONNECTED = "runnersConnected";
export const RUNNER_PLACES = "runnerPlaces";

/** How long a run that outlives its socket may go on with none of its install's sockets open before it's stopped. */
export const ALONE_MS = 10 * 60 * 1000;
/** How many replies wait at once for each install that may have missed them. */
export const UNHEARD_REPLIES = 50;
/** How many pushes one install may get: a minute's bucket and an hour's, each refilling at its own rate. */
export const PUSH_RATES = { minute: { burst: 10, ms: 60_000 }, hour: { burst: 60, ms: 60 * 60_000 } };
/** How long one calendar search reads for, then checks again which accounts are still connected. Together they end within the time Home waits (ANSWER_MS). */
export const CALENDAR_SEARCH_MS = 10_000;
export const CALENDAR_CHECK_MS = 3_000;
/** A confirm push's text for a run that read his iPhone, whose prompt can hold codes and messages the lock screen would show. */
export const PRIVATE_CONFIRM = "A step needs your yes. Open Remy to see it.";
/**
 * The window's messages that only read, open a sign-in page, change a local view or preference, or hand off to a
 * request whose yes is checked there (V-04). Every other window message (a send, delete, disconnect, edit, schedule,
 * and anything added later) needs a socket that proved its device key once DEVICE_KEYS asks for it.
 */
export const OPEN_WINDOW = new Set<string>([
  "history.get", "apps.list", "apps.catalog", "weather.get", "feed.get", "feed.draft", "feed.detail", "feed.find", "feed.mutes", "feed.unmute",
  "quick.pin", "quick.remove", "place.set", "confirm.answer", "memory.list", "memory.learning", "calendar.get", "calendar.show", "calendar.find", "event.open", "tasks.get",
  "did.get", "suggestions.get", "suggestion.act", "suggestion.feedback", "suggestions.settings", "scan.status", "scan.retry", "catchup.get", "devices.list",
  "task.errand", "task.help",
]);
/** Window messages that add or take away a home's devices: only a socket that proved its device key, whatever DEVICE_KEYS says (L-1). */
export const KEYED_ALWAYS = new Set<string>(["devices.link", "devices.join.answer", "device.remove", "device.nickname", "runners.invite", "runners.remove", "billing.open", "github.status", "github.connect", "github.disconnect", "github.token", "whoop.status", "whoop.connect", "whoop.disconnect", "whoop.day"]);

export const BACKGROUND_TIER = /\bagents?\b|\bin the background\b/i;
/** Set only by the Worker on a connection it routed: the install token to bill, and the home's name. */
export const BILLING = "x-remy-billing";
/** Set by the Worker, never by the node: "1" when the connection proved the install's registered device key. */
export const KEYED = "x-remy-device-keyed";
/** Set only by the Worker: the device key a connection proved that its install hasn't registered, for a re-link (K-02). */
export const PROVEN = "x-remy-device-proven";
export const REGISTERED_KEY = "x-remy-device-registered-key";
export const HOME = "x-remy-home";
/** Set only by the Worker: the connection's city-level place, from Cloudflare's IP location. */
export const PLACE = "x-remy-place";
/** Set only by the phone line (PhoneLine) on its own socket to his home; the Worker drops it from anything outside. */
export const LINE = "x-remy-phone-line";
/** What a call's connection has where a device has its install id. Each gets its own, so a yes on one call never answers what another was asked. */
export const LINE_NODE = "phone-line:";
/** A read of the inbox this recent is reused, so a narrower plan ("just the promotions") doesn't read it all again. */
export const SCAN_FRESH_MS = 10 * 60 * 1000;
/** A confirm the person doesn't answer in this long is dropped. */
export const CONFIRM_TTL_MS = 5 * 60 * 1000;

/** How many entries the Memory page gets when it doesn't say. */
export const MEMORY_PAGE = 200;
/** The calendar a window gets before it has asked for a range: a week from today. */
export const CALENDAR_DAYS = 7;
/** How often the Directory drops request rollups past their 30 days. */
export const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;
/** How soon the Directory's alarm retries a sign-out that didn't finish. */
export const SIGN_OUT_RETRY_MS = 60 * 1000;
/** A run with no finished step for this long is shown as stuck. */
export const STUCK_MS = 90_000;
/** How many feed items one feed.draft drafts. */
export const DRAFTS_AT_ONCE = 10;

/** A sign-in that lands later than this offers nothing: he has likely moved on. */
export const RESUME_MS = 15 * 60 * 1000;
/** Requests longer than this aren't kept to finish, and a home keeps at most this many at once. */
export const RESUME_CHARS = 280;
export const RESUME_LINES = 6;
export const RESUMES = 10;
/** A catch-up is reused for this long when he opens the card again, so it costs one model call. */
export const CATCHUP_KEEP_MS = 30 * 60 * 1000;
/** At most this many Slack messages go into one catch-up. */
export const CATCHUP_ITEMS = 12;
/** An errand lookup is reused for this long when he opens the task again, so each task costs one lookup. */
export const ERRAND_KEEP_MS = 12 * 60 * 60 * 1000;

/** How far back a second Send on an email he already answered looks for the same words before sending them again. */
export const REPLY_AGAIN_MS = 60 * 60 * 1000;
/** Window messages beyond the shipped set that this brain handles, pushed once after `ready` so the window shows only buttons that work. */
export const FEATURES = ["gmail.review.v1", "feed.detail", "feed.find", "mail.teach", "event.rsvp", "suggestion.feedback", "run.review", "usage.get", "task.help", "activity.undo", "memory.remember", "did.get"];
/** A home whose node hasn't connected for this long gets no more proactive checks until it does. */
export const CHECKS_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
/** How soon the alarm looks again at a daily bot whose time has passed but that couldn't start: a full slot, or already working. */
export const BOT_RETRY_MS = 60 * 1000;
/** How long one proactive check may take before the alarm gives up on it and schedules the next. */
export const CHECK_TIMEOUT_MS = 2 * 60 * 1000;
/** How long a mail check waits for the model to read new mail before it goes on with what the rules found. */
export const MAIL_READ_MS = 50_000;
/** How long one model call of an agent may take. */
export const AGENT_CALL_MS = 4 * 60 * 1000;
/** How long an email waiting for his yes may take to find the conversation it answers. The card shows without it after that. */
export const CONVERSATION_MS = 10_000;
/** How long one feed send, or one check of whether it posted, may take before its outcome counts as unknown. */
export const SEND_TIMEOUT_MS = 20_000;
export const GMAIL_GONE = "That Gmail mailbox isn't connected. Refresh Inbox to see mail from connected accounts.";
export const APP_NAMES: Record<string, string> = { gmail: "Gmail", outlook: "Outlook", slack: "Slack" };
export const ACCOUNT_SESSION = "composioAccountSession:";
export const SCAN_PROGRESS_CAPABILITY = "scan.progress";
export const CONNECT_SCAN_FEATURE = "scan.connect";
export const CONNECT_SCAN_GMAIL_ACCOUNTS = 3;
export const CONNECT_SCAN_EXPIRY = 10 * 60_000;

export const OUTLOOK_CONNECT_EXPIRY = 10 * 60_000;
export const OUTLOOK_ENROLLED = "outlookMailNamespaceTouched";
/** The routes the Directory answers over HTTP (src/api.ts). */
/** How many paid-service calls a home takes from the Directory at once; any it hasn't used by midnight UTC are lost. */
export const CALL_BLOCK = 10;
/** What the window and the agent hear when a home's paid-service calls for the day are used up. */
export const CALLS_REFUSED = {
  home: "You've reached today's limit for your connected apps and memory. It resets at midnight UTC.",
  service: "Remy's daily limit for the beta has been reached. It resets at midnight UTC.",
};
/** A client that lists this in `hello` gets `reply.partial` frames: the answer to a request so far, replaced by its turn. */
export const PARTIALS = "reply.partial.v1";
export const PARTIAL_MS = 100;
/** How fast a node may send Home-window messages and requests: a burst, refilled at a steady rate. Words that stop work have their own, so the requests before it don't use up his Stop. */
export const RATES = { window: { burst: 60, perMinute: 60 }, core: { burst: 240, perMinute: 600 }, runner: { burst: 2000, perMinute: 6000 }, request: { burst: 10, perMinute: 12 }, stop: { burst: 30, perMinute: 30 }, mail: { burst: 120, perMinute: 240 } };

/** How long his typed request for a store call dials by itself. After that it waits for his tap. */
export const STALE_ASK_MS = 24 * 60 * 60_000;
/** What a node hears when it sends faster than RATES. */
export const PASSPORT_WITHHELD = "I don't need or save passport numbers. For travel checks, share only the issuing country.";
export const TOO_FAST = "Too many requests at once. Try again in a moment.";
export const DIRECTORY_ROUTES = /^\/(v1\/account$|v1\/account\/sign-out$|v1\/account\/redeem$|v1\/device\/challenge$|v1\/feedback$|v1\/crash-reports$)/;

/** How often a connected install is checked with jarvis-keys again, so a revocation there closes its socket. */
export const RECHECK_MS = 5 * 60 * 1000;
/** Which viewers may see which installs' screens (src/screens.ts), and the home's screen time today. */
export const SCREEN_PAIRS = "screenPairs";
export const SCREEN_DAY = "screenDay";
/** Each live session's start, end and TURN usernames, so one a restart lost from memory is still revoked and counted at the next screen message. */
export const SCREEN_TURN = "screenTurn";

/** How long a usage read waits for jarvis-keys' Live minutes before going on without them. */
export const LIVE_MS = 2000;

/** How long a sign-in check waits for jarvis-keys. Without a limit, a hung one left a device connecting for as long as it would wait. */
export const INSTALL_CHECK_MS = 10_000;

/** Every card's id is a crypto.randomUUID(); an answer naming anything else was never about a card. */
export const CARD_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export const CARD_GONE = "That card had already gone, so this press did nothing. Check whether it went through before asking me again.";

/** A follow-through that says a file is attached or the thing is done, which only the person can make true. */
export const CLAIMED = /\b(attached|attaching|enclosed)\b|\bi(['’]ve| have) (just |now |already )?(sent|attached|shared|finished|done|completed)\b|\b(it['’]?s|it is|all) (done|finished|sent)\b/i;
