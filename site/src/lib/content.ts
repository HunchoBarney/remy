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
    note: "Remy works through them. On Mac and Windows, Remy asks you to approve sensitive actions, like sending a message or deleting a file.",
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
      "Remy is a voice assistant for your devices. On Mac, say “Hey Remy” and ask for help with your apps. Home shows to-dos, jobs, and what needs your approval. Mac and Windows are in invite beta; the iPhone companion and Fire TV pairing are coming soon.",
  },
  {
    question: "Which devices can I use with Remy?",
    answer: `The invite beta is on Apple silicon Macs running ${siteConfig.macOS} or later and on Windows. Windows 0.1.2 requires 64-bit Windows 10 (2004 or later) or Windows 11 and TPM 2.0. iPhone and Fire TV aren’t available to testers yet.`,
  },
  {
    question: "Can I talk to Remy away from my Mac?",
    answer:
      "You can speak hands-free from across the room to Remy on your Mac. Invited Windows testers can talk to Remy on the PC itself. The iPhone companion is built but isn’t installable yet. Mac-to-PC control and Fire TV pairing aren’t offered in this beta.",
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
      "For work that uses the Mac screen, Remy can send a screenshot to OpenAI so it knows where to click. That is why macOS asks for Screen Recording permission. Screenshots aren’t saved to your chat history or memory.",
  },
  {
    question: "Will Remy do things without asking?",
    answer:
      "For supported actions such as sending a draft in the Mac beta, Remy shows you what it wants to do and waits for your approval. Check the prompt before you approve.",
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
      "Request a beta invite for Mac or Windows, or join the launch waitlist. A waitlist reservation does not charge you or make iPhone or Fire TV available.",
  },
];
