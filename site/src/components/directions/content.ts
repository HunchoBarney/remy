import { faqs } from "@/lib/content";

/* Words and data both directions share. The demos and the spoken lines are
   the ones on the live landing page; the people come from JARA-100's
   recommendation to lead with everyday Mac users. */

export const ARM = {
  red: "#E85262",
  lime: "#B8DC36",
  blue: "#507EEC",
  pink: "#F784AA",
} as const;

/** Eight agent cursors: Remy's four arm colours, then four from the same family. */
export const AGENT_COLOURS = [
  "#E85262",
  "#507EEC",
  "#8FB31F",
  "#F784AA",
  "#F2994A",
  "#7B61FF",
  "#14A38B",
  "#141414",
] as const;

export type DemoItem = {
  id: string;
  said: string;
  title: string;
  app: string;
  logo: string;
  colour: string;
  steps: [string, string, string];
};

export const DEMOS: DemoItem[] = [
  {
    id: "nudge",
    said: "Hey Remy, reply to Dana.",
    title: "The email you forgot to answer",
    app: "Gmail",
    logo: "google-gmail",
    colour: ARM.red,
    steps: [
      "Dana’s email has waited four days, and it’s due Monday.",
      "Remy writes the reply and shows it to you.",
      "Say “send it”, and it’s sent.",
    ],
  },
  {
    id: "promise",
    said: "Hey Remy, send Priya the deck from Downloads.",
    title: "What you promised, before it slips",
    app: "Gmail",
    logo: "google-gmail",
    colour: ARM.blue,
    steps: [
      "You told Priya you’d send the deck on Friday.",
      "On Friday, Remy reminds you.",
      "It attaches the deck and asks before it sends.",
    ],
  },
  {
    id: "deadline",
    said: "Hey Remy, put what’s due in that email on my calendar.",
    title: "A deadline buried in an email",
    app: "Calendar",
    logo: "google-calendar",
    colour: "#8FB31F",
    steps: [
      "The form’s due date is in the sixth paragraph.",
      "Remy finds it and adds it to your calendar.",
      "The link to the form comes with it.",
    ],
  },
  {
    id: "meeting",
    said: "Hey Remy, join it and pull up the prep doc.",
    title: "A meeting in nine minutes",
    app: "Zoom",
    logo: "zoom",
    colour: ARM.pink,
    steps: [
      "You’re in the middle of something else.",
      "Remy joins the call for you.",
      "The doc you need opens beside it.",
    ],
  },
  {
    id: "text",
    said: "Hey Remy, text Eknoor I’m running late.",
    title: "A text with your hands full",
    app: "Messages",
    logo: "apple",
    colour: "#14A38B",
    steps: [
      "Remy finds the right Eknoor, even when it mishears the name.",
      "It reads the text back to you.",
      "Say “send”, and it’s sent.",
    ],
  },
  {
    id: "across-apps",
    said: "Hey Remy, save the Acme invoice to Taxes and remind me to pay it Friday.",
    title: "Several apps, one sentence",
    app: "Finder",
    logo: "apple",
    colour: "#7B61FF",
    steps: [
      "Remy finds the invoice in your mail.",
      "It saves it to your Taxes folder.",
      "It adds the reminder while your hands stay where they are.",
    ],
  },
];

export const SAID: [string, string][] = [
  ["google-gmail", "Reply to Alex that Thursday works"],
  ["google-calendar", "Move my 3 o’clock to Friday"],
  ["google-gmail", "Nudge Dana about the lease"],
  ["spotify", "Play my focus playlist"],
  ["slack", "Tell the team I’m running late"],
  ["notion", "Add milk to my grocery list"],
  ["whatsapp", "Read me my new messages"],
  ["youtube", "Pause the video"],
  ["google-drive", "Find the deck Sam sent"],
  ["zoom", "Join my next meeting"],
  ["apple", "Make the text bigger"],
  ["chrome", "What’s on this page?"],
];

export const APPS: [string, string][] = [
  ["safari", "Safari"],
  ["chrome", "Chrome"],
  ["google-gmail", "Gmail"],
  ["google-calendar", "Google Calendar"],
  ["slack", "Slack"],
  ["notion", "Notion"],
  ["whatsapp", "WhatsApp"],
  ["spotify", "Spotify"],
  ["applemusic", "Apple Music"],
  ["youtube", "YouTube"],
  ["google-drive", "Google Drive"],
  ["googlesheets", "Google Sheets"],
  ["zoom", "Zoom"],
  ["microsoft-teams", "Microsoft Teams"],
  ["figma", "Figma"],
  ["messenger", "Messenger"],
  ["telegram", "Telegram"],
  ["dropbox", "Dropbox"],
  ["todoist", "Todoist"],
  ["netflix", "Netflix"],
  ["googlemaps", "Google Maps"],
  ["openai", "ChatGPT"],
  ["claude", "Claude"],
  ["duolingo", "Duolingo"],
];

/** Everyday Mac users first (JARA-100): busy professionals, owner-operators, students. */
export const PEOPLE = [
  {
    id: "pro",
    who: "Busy professionals",
    slips: "The reply you owe, the meeting that moved, the invoice due Friday.",
    remy: "Remy keeps the list, drafts the reply and moves the meeting when you say so.",
    said: "Hey Remy, what am I waiting on?",
    time: "8:40 am",
    colour: ARM.blue,
    logos: ["google-gmail", "google-calendar", "slack"],
  },
  {
    id: "owner",
    who: "Owner-operators",
    slips:
      "You’re the whole back office, and the quote you promised a client is still in Downloads.",
    remy: "Remy does the Mac chores you say out loud and remembers what you promised.",
    said: "Hey Remy, send Acme the quote I made yesterday.",
    time: "1:15 pm",
    colour: ARM.red,
    logos: ["google-drive", "google-gmail", "googlesheets"],
  },
  {
    id: "student",
    who: "Students",
    slips:
      "The due date buried in a class email, the form nobody reminded you about.",
    remy: "Remy finds what’s due, puts it on your calendar and reminds you before it slips.",
    said: "Hey Remy, what’s due this week?",
    time: "11:05 pm",
    colour: "#8FB31F",
    logos: ["google-gmail", "google-calendar", "notion"],
  },
] as const;

export const FAQ = [
  ...[
    "What is Remy?",
    "Will Remy do things without asking?",
    "Is Remy always listening?",
    "What leaves my Mac?",
    "Is my data used to train AI models?",
  ].map((q) => faqs.find((f) => f.question === q)!),
  {
    question: "Can I stop Remy partway through?",
    answer:
      "Yes. Say “stop”, “cancel” or “wait” at any time and everything Remy is doing stops.",
  },
];

export const AGENTS = [
  { name: "Mail", task: "Drafting the reply to Dana" },
  { name: "Calendar", task: "Moving your 3 o’clock to Friday" },
  { name: "Files", task: "Saving the Acme invoice to Taxes" },
  { name: "Notes", task: "Adding milk to the grocery list" },
  { name: "Messages", task: "Telling Eknoor you’re running late" },
  { name: "Browser", task: "Finding the form that’s due" },
  { name: "Music", task: "Starting your focus playlist" },
  { name: "Zoom", task: "Opening the prep doc for 2:00" },
] as const;
