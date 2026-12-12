import { siteConfig } from "@/site.config";

/** What you can say, grouped by how Remy handles it. */
export const examples = [
  {
    kind: "Single commands",
    note: "Run on your Mac.",
    phrases: [
      "Open Safari",
      "Put this window on the left",
      "Go to desktop 2",
      "Click Send",
      "Pause the music",
      "Play my focus playlist",
    ],
  },
  {
    kind: "Questions",
    note: "About your day, or what’s on your screen.",
    phrases: [
      "What needs me today?",
      "What’s on my screen?",
      "Which window has the invoice?",
    ],
  },
  {
    kind: "Multi-step tasks",
    note: "Remy works through them, and asks before it sends.",
    phrases: [
      "Reply to Dana that Monday works",
      "Put what’s due in that email on my calendar",
      "Find the PDF Maya sent and attach it to a new email",
    ],
  },
  {
    kind: "Memory",
    note: "Kept until you say forget.",
    phrases: [
      "Remember that I prefer window seats",
      "What did I ask you to remember about Sam?",
      "Forget that",
    ],
  },
] as const;

export const faqs: ReadonlyArray<{ question: string; answer: string }> = [
  {
    question: "What is Remy?",
    answer:
      "Remy is a voice assistant for your Mac. Say “Hey Remy” and what you need, and Remy does it in the apps you already use. From the mail, calendar and apps you connect, it keeps track of what’s due, what you’re waiting on and what you promised. It asks before it sends, pays or deletes.",
  },
  {
    question: "Which Macs does Remy run on?",
    answer: `Remy needs a Mac running ${siteConfig.macOS} or later, a microphone, and an internet connection. Remy is Mac-only for now.`,
  },
  {
    question: "Is Remy always listening?",
    answer:
      "Remy listens for “Hey Remy” on your Mac. The wake word is recognised on the device, and nothing you say leaves your Mac until you’ve said it. After that, your voice goes to OpenAI so Remy can understand and answer you, until the conversation goes quiet.",
  },
  {
    question: "What leaves my Mac?",
    answer:
      "Your voice and the conversation go to OpenAI so Remy can answer you. While Remy works in your apps, screenshots of your screen go to OpenAI so it can see where to click. The mail, calendar and other apps you connect are reached through Composio, which holds those sign-ins. What Remy remembers is kept by Remy’s service on Cloudflare and by Supermemory. The privacy policy lists all of it.",
  },
  {
    question: "Does Remy take screenshots?",
    answer:
      "Yes, while it’s doing something on your Mac. Each step sends a screenshot to OpenAI so Remy can see the screen, which is why Remy asks for Screen Recording permission. Screenshots aren’t saved to your chat history or memory.",
  },
  {
    question: "Will Remy do things without asking?",
    answer:
      "Remy does what you clearly asked for. Before anything with consequences, like sending, deleting or paying, it shows you exactly what it will do and waits for your yes.",
  },
  {
    question: "Does Remy remember things?",
    answer:
      "Yes. It remembers what you tell it to and learns from your conversations, and your chat history is kept until you delete it. Say “forget that”, “forget everything about Sam” or “forget everything”, or delete things in Remy’s Memory page.",
  },
  {
    question: "Is my data used to train AI models?",
    answer:
      "No. We don’t sell your data or use it to train models. Remy reaches OpenAI through its API, which doesn’t train on API data by default.",
  },
  {
    question: "What does the beta cost?",
    answer:
      "Nothing. The private beta is free while we finish Remy. Usage has a daily limit during the beta.",
  },
  {
    question: "How do I get Remy?",
    answer:
      "Request an invite. We’re letting people in a few at a time, and we’ll email you a download link when there’s a spot.",
  },
];
