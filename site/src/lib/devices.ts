import { siteConfig } from "@/site.config";

export const devices = [
  {
    id: "mac",
    name: "Mac",
    status: "Invite beta",
    summary:
      "Say “Hey Remy” from across the room. Use Home to see what’s running and what needs your yes.",
    details: `Requires ${siteConfig.macOS} or later on Apple silicon, a microphone and internet. The Mac invite has your download. The current beta needs a first-open step in Privacy & Security.`,
  },
  {
    id: "windows",
    name: "Windows PC",
    status: "Invite beta · 0.1.2",
    summary:
      "The Windows installer is available for invited testers. Talk to Remy on the PC itself.",
    details:
      "Requires 64-bit Windows 10 version 2004 or later, or Windows 11, TPM 2.0 and internet. No admin rights are needed to install. Use the invite code you were sent. Controlling the PC from your Mac is not part of this beta.",
  },
  {
    id: "iphone",
    name: "iPhone",
    status: "Coming soon",
    summary:
      "A companion for talking to Remy away from your desk and seeing what needs your approval.",
    details:
      "The companion is built, but testers can’t install it yet. Apple Developer enrollment is still pending. It’s designed to ask and approve, not to control other iPhone apps.",
  },
  {
    id: "fire-tv",
    name: "Fire TV",
    status: "Coming soon",
    summary: "A paired TV screen for Remy. Not available to testers yet.",
    details:
      "The receiver is built. Pairing with your Mac and sending its screen still need to pass a real Fire TV hardware check before we offer setup.",
  },
] as const;
