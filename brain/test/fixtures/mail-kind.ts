/**
 * A labelled mailbox for mailKind: invented senders and messages (no real mail) across what earns a place in Needs you
 * (people and his real commitments) and what doesn't (promotions, newsletters, automated notices, cold outreach).
 */
import type { MailKind } from "../../src/mail-kind.ts";

export interface LabelledMail {
  id: string;
  from: string;
  subject: string;
  text: string;
  labels?: string[];
  headers?: Record<string, string>;
  known?: true;
  kind: MailKind;
  /** Written by a person, so a reply draft may be offered; every "person" email is, and this marks the rest. */
  person?: true;
}

const P = ["CATEGORY_PERSONAL"];
const U = ["CATEGORY_UPDATES"];
const PROMO = ["CATEGORY_PROMOTIONS"];
const UNSUB = { "List-Unsubscribe": "<mailto:unsubscribe@mail.example.test>" };

export const LABELLED_MAIL: LabelledMail[] = [
  // People writing to him, most waiting on an answer.
  { id: "mom-dinner", from: "Mom <harjit.gill@gmail.test>", known: true, labels: P, kind: "person",
    subject: "Dinner Sunday?", text: "Are you coming for dinner on Sunday? Your dad wants to know if he should make extra." },
  { id: "priya-deck", from: "Priya Shah <priya.shah@acme.test>", known: true, labels: P, kind: "person",
    subject: "Re: Q1 roadmap deck", text: "Thanks for the draft. Could you send me the final version by Thursday so I can share it with the board?" },
  { id: "sam-pr", from: "Sam Ortiz <sam@ortiz.test>", known: true, labels: P, kind: "person",
    subject: "Contract review", text: "Can you take a look at section 4 of the contract and let me know if the payment terms work for you?" },
  { id: "landlord", from: "Daniel Reyes <dreyes.properties@gmail.test>", labels: P, kind: "person",
    subject: "Plumber visit", text: "Hi Alex, the plumber can come Tuesday or Wednesday morning. Which day works better for you?" },
  { id: "coach", from: "Jordan Lee <jordan@lee-fitness.test>", known: true, labels: P, kind: "person",
    subject: "Moving our session", text: "Something came up on Friday. Are you free Saturday at 10 instead?" },
  { id: "recruiter-known", from: "Alicia Moreno <alicia.moreno@northwind.test>", known: true, labels: P, kind: "person",
    subject: "Re: Offer details", text: "Great talking today. Please confirm by Monday whether the start date of Jan 12 works." },
  { id: "friend-trip", from: "Arjun <arjun.m@gmail.test>", known: true, labels: P, kind: "person",
    subject: "tahoe in jan", text: "yo we're doing tahoe jan 16-19, you in? need a headcount for the cabin by friday" },
  { id: "teammate-question", from: "Nina Patel <nina@acme.test>", labels: P, kind: "person",
    subject: "Access to the analytics dashboard", text: "Hey, I'm new on the growth team. Do you know who can give me access to the analytics dashboard?" },
  { id: "photos-fyi", from: "Arjun <arjun.m@gmail.test>", known: true, labels: P, kind: "person",
    subject: "photos from saturday", text: "Here are the photos from Saturday. Had a great time." },
  { id: "thanks", from: "Priya Shah <priya.shah@acme.test>", known: true, labels: P, kind: "person",
    subject: "Re: Intro", text: "Thanks so much!\n\nOn Tue, Dec 8, 2026 at 9:12 AM Alex wrote:\n> Priya, meet Sam. Can you two find a time?" },
  { id: "sister-fyi", from: "Simran Gill <simran.gill@gmail.test>", known: true, labels: P, kind: "person",
    subject: "Grandma's birthday", text: "Just so you know, we got grandma the photo book from all of us. You owe me $40 whenever." },
  { id: "neighbour-fyi", from: "Tom Becker <tom.becker@outlook.test>", labels: P, kind: "person",
    subject: "Your package", text: "Hi, a package for you was left at my door by mistake. I put it on your porch." },
  { id: "buyer-deal", from: "Dana Reyes <dana.reyes@gmail.test>", labels: P, kind: "person",
    subject: "Re: the deal on the car", text: "We can do $14,500 if you can meet Saturday. Does that work?" },
  { id: "realtor-sale", from: "Grace Kim <grace.kim@gmail.test>", labels: P, kind: "person",
    subject: "Sale of the house", text: "The buyers countered at 610. Can you call me today?" },
  { id: "parent-followup", from: "Laura Chen <laura.chen@gmail.test>", labels: P, kind: "person",
    subject: "Carpool", text: "Following up on my last email about the school carpool. Can we hop on a quick call tonight?" },
  { id: "stranger-late", from: "Carlos Vega <carlos.vega.plumbing@gmail.test>", labels: P, kind: "person",
    subject: "Running late", text: "Hi Alex, hope you're doing well. Quick heads up, I'm running 15 min late for the 2pm job." },
  { id: "stranger-quick-question", from: "Hannah Kim <hannah.kim@stanford.test>", labels: P, kind: "person",
    subject: "Quick question about your talk", text: "Hope this finds you well! I loved your talk on voice agents. Are the slides online anywhere?" },
  // His real commitments.
  { id: "sister-flight", from: "Simran Gill <simran.gill@gmail.test>", known: true, labels: P, kind: "travel",
    subject: "Fwd: Your flight confirmation - SFO to MCO", text: "---------- Forwarded message ---------\nConfirmation code: QX7P2L. Alaska Airlines flight 1234 departs SFO Fri, Dec 18 7:05 AM." },
  { id: "alaska-confirm", from: "Alaska Airlines <confirmation@alaskaair.test>", labels: U, kind: "travel",
    subject: "Your flight confirmation: SFO to MCO, Dec 18", text: "Thanks for booking. Confirmation code QX7P2L. Flight 1234 departs 7:05 AM." },
  { id: "united-checkin", from: "United Airlines <unitedairlines@united.test>", labels: U, kind: "travel",
    subject: "Check-in is now open for your flight to Denver", text: "Check in now and get your boarding pass." },
  { id: "marriott-stay", from: "Marriott Bonvoy <reservations@marriott.test>", labels: U, kind: "travel",
    subject: "Reservation confirmed: Orlando World Center, Dec 18-22", text: "Your reservation is confirmed. Confirmation number 84422190. Check-in 4:00 PM." },
  { id: "hertz-rental", from: "Hertz <noreply@hertz.test>", labels: U, kind: "travel",
    subject: "Your Hertz rental reservation is confirmed", text: "Pick up at MCO Dec 18, 10:00 AM. Return Dec 22. Confirmation H8812345." },
  { id: "airbnb", from: "Airbnb <automated@airbnb.test>", labels: U, kind: "travel",
    subject: "Booking confirmed: Cabin in South Lake Tahoe", text: "You're going to South Lake Tahoe! Check-in Jan 16 after 3 PM." },
  { id: "delta-delay", from: "Delta Air Lines <DeltaAirLines@t.delta.test>", labels: U, kind: "travel",
    subject: "Flight delayed: DL 482 to Seattle now departs 9:40 PM", text: "Your flight has a new departure time." },
  { id: "amtrak", from: "Amtrak <etickets@amtrak.test>", labels: U, kind: "travel",
    subject: "Amtrak: Your eTicket receipt and itinerary", text: "Coast Starlight, Dec 28. Reservation number 4F2A9C." },

  { id: "disney-tickets", from: "Walt Disney World <wdw.tickets@disneyworld.test>", labels: U, kind: "event",
    subject: "Your Walt Disney World tickets are confirmed", text: "Order 1182-4471. 4-Day Magic Kingdom tickets for Dec 19-22. Park reservations required." },
  { id: "ticketmaster-order", from: "Ticketmaster <customer_support@email.ticketmaster.test>", labels: U, kind: "event",
    subject: "You got the tickets! Order confirmed for Khalid at Chase Center", text: "Your mobile tickets will be in the app 48 hours before the show." },
  { id: "seatgeek", from: "SeatGeek <hello@seatgeek.test>", labels: U, kind: "event",
    subject: "Your tickets for Warriors vs. Lakers", text: "Your e-tickets are ready. Sat, Jan 9, 7:30 PM, Section 112." },
  { id: "museum", from: "SFMOMA <admissions@sfmoma.test>", labels: U, kind: "event",
    subject: "Admission confirmed: SFMOMA, Dec 27", text: "Show this QR code at the entrance. Timed entry 11:00 AM." },

  { id: "dentist", from: "Bright Smile Dental <appointments@brightsmile.test>", labels: U, kind: "appointment",
    subject: "Appointment reminder: cleaning on Tue Dec 15 at 2:30 PM", text: "Reply C to confirm or call us to reschedule." },
  { id: "one-medical", from: "One Medical <no-reply@onemedical.test>", labels: U, kind: "appointment",
    subject: "Your appointment with Dr. Chen is confirmed", text: "Thursday, Dec 17 at 9:00 AM at the Embarcadero office." },
  { id: "opentable", from: "OpenTable <member_services@opentable.test>", labels: U, kind: "appointment",
    subject: "Your reservation at Nopa is confirmed", text: "Table for 4 on Saturday, Dec 12 at 7:30 PM." },
  { id: "barber", from: "Booksy <no-reply@booksy.test>", labels: U, kind: "appointment",
    subject: "Appointment confirmed with Marco at Fade Studio", text: "Wed, Dec 16, 6:00 PM. Haircut and beard trim." },

  { id: "pge", from: "PG&E <customerservice@pge.test>", labels: U, kind: "bill",
    subject: "Your PG&E bill is ready", text: "Amount due $142.18. Due date Dec 28, 2026." },
  { id: "verizon", from: "Verizon <verizonwireless@vzw.test>", labels: U, kind: "bill",
    subject: "Your Verizon bill is ready to view", text: "Your balance of $95.40 is due Jan 3." },
  { id: "chase", from: "Chase <no.reply.alerts@chase.test>", labels: U, kind: "bill",
    subject: "Your credit card statement is available", text: "Minimum payment $35.00 due Jan 5. Statement balance $1,204.55." },
  { id: "contractor-invoice", from: "Bay Electric <billing@bayelectric.test>", labels: U, kind: "bill",
    subject: "Invoice #1043 from Bay Electric", text: "Invoice for panel upgrade: $1,850.00. Due on receipt." },
  { id: "rent", from: "Avalon Residents <payments@avalonliving.test>", labels: U, kind: "bill",
    subject: "Rent is due January 1", text: "Your January rent of $3,200 is due Jan 1. Autopay is off." },

  { id: "prime-renewal", from: "Amazon <prime@amazon.test>", labels: U, kind: "renewal",
    subject: "Your Prime membership renews on Dec 20", text: "We'll charge $139.00 to your card ending 4421." },
  { id: "domain-renewal", from: "Namecheap <support@namecheap.test>", labels: U, kind: "renewal",
    subject: "Domain renewal notice: remy.test expires in 14 days", text: "Auto-renew is off for this domain." },
  { id: "insurance-renewal", from: "Lemonade <help@lemonade.test>", labels: U, kind: "renewal",
    subject: "Your renters policy renews automatically on Jan 2", text: "Your new premium is $14.20/month." },

  { id: "amazon-shipped", from: "Amazon.com <shipment-tracking@amazon.test>", labels: U, kind: "delivery",
    subject: "Shipped: \"Anker USB-C Charger\" and 1 more item", text: "Arriving Saturday. Track your package." },
  { id: "ups-out", from: "UPS <mcinfo@ups.test>", labels: U, kind: "delivery",
    subject: "UPS Update: Package Scheduled for Delivery Today", text: "Your package is out for delivery. Tracking number 1Z999AA10123456784." },
  { id: "fedex", from: "FedEx <TrackingUpdates@fedex.test>", labels: U, kind: "delivery",
    subject: "Your FedEx package is on its way", text: "Scheduled delivery Tuesday by end of day." },
  { id: "delivered", from: "USPS <USPSInformeddelivery@usps.test>", labels: U, kind: "delivery",
    subject: "Your item was delivered", text: "Your item was delivered in or at the mailbox at 2:14 pm." },

  { id: "calendar-invite", from: "Priya Shah (Google Calendar) <calendar-notification@google.test>", labels: U, kind: "invite",
    subject: "Invitation: Q1 planning @ Mon Dec 14, 2pm - 3pm (PST)", text: "Priya Shah has invited you to this event. Going? Yes - Maybe - No" },
  { id: "partiful", from: "Partiful <hello@partiful.test>", labels: U, kind: "invite",
    subject: "Arjun invited you to Arjun's 30th", text: "Sat, Jan 23, 8 PM. RSVP on Partiful." },
  { id: "friend-invite", from: "Simran Gill <simran.gill@gmail.test>", known: true, labels: P, kind: "invite", person: true,
    subject: "You're invited: holiday potluck at ours", text: "Dec 24 at 6. Can you bring dessert?" },

  { id: "card-declined", from: "Spotify <no-reply@spotify.test>", labels: U, kind: "account",
    subject: "Action required: your payment method was declined", text: "Update your payment method to keep listening to Premium." },
  { id: "bank-suspicious", from: "Chase <no.reply.alerts@chase.test>", labels: U, kind: "account",
    subject: "Suspicious activity on your account", text: "We noticed a transaction we want to confirm with you. Did you make this purchase?" },
  { id: "irs-verify", from: "Coinbase <no-reply@coinbase.test>", labels: U, kind: "account",
    subject: "Verify your identity to keep trading", text: "Your account will be restricted on Dec 20 unless you finish verification." },

  // Promotions.
  { id: "cars", from: "Cars.com <offers@cars.com>", labels: P, kind: "promotion",
    subject: "Price drop! Claim your Tesla before it's gone", text: "The price dropped by $2572." },
  { id: "kalshi", from: "Kalshi <member@kalshi.com>", labels: P, headers: { "List-Id": "Bonuses <bonuses.kalshi.com>" }, kind: "promotion",
    subject: "Your $25 bonus is waiting, Alex", text: "Claim your bonus before it expires." },
  { id: "hawaii", from: "Alaska Airlines <alaskaair@ifly.alaskaair.test>", labels: PROMO, headers: UNSUB, kind: "promotion",
    subject: "Fly to Hawaii from $199", text: "Book by Friday. Fares from $199 one way." },
  { id: "marriott-promo", from: "Marriott Bonvoy <email@marriott-email.test>", labels: PROMO, headers: UNSUB, kind: "promotion",
    subject: "Book now and earn 3,000 bonus points", text: "Your next stay is waiting. Book now." },
  { id: "ticket-onsale", from: "Ticketmaster <ticketmaster@email.ticketmaster.test>", labels: PROMO, headers: UNSUB, kind: "promotion",
    subject: "Tickets on sale now: Bad Bunny at Levi's Stadium", text: "Get tickets before they're gone." },
  { id: "ubereats", from: "Uber Eats <uber@uber.test>", labels: PROMO, headers: UNSUB, kind: "promotion",
    subject: "50% off your next 3 orders", text: "Use code SAVE50 at checkout. Unsubscribe." },
  { id: "nike", from: "Nike <nike@official.nike.test>", labels: PROMO, headers: UNSUB, kind: "promotion",
    subject: "New arrivals just dropped", text: "Shop now. Members get free shipping." },
  { id: "amazon-deals", from: "Amazon.com <store-news@amazon.test>", labels: PROMO, headers: UNSUB, kind: "promotion",
    subject: "Alex, deals picked for you", text: "Based on your recent orders. Shop now." },
  { id: "disney-promo", from: "Disney+ <disneyplus@mail.disneyplus.test>", labels: PROMO, headers: UNSUB, kind: "promotion",
    subject: "Last chance: Disney+ and Hulu bundle for $2.99", text: "Offer ends Dec 15." },
  { id: "free-delivery", from: "DoorDash <no-reply@doordash.test>", labels: PROMO, kind: "promotion",
    subject: "Free delivery on your next order", text: "Treat yourself tonight. Offer ends soon." },
  { id: "renew-promo", from: "NYTimes <nytimes@email.nytimes.test>", labels: PROMO, headers: UNSUB, kind: "promotion",
    subject: "Come back for $1 a week", text: "We miss you. Renew today for just $1/week. Unsubscribe." },
  { id: "promo-primary", from: "Robinhood <hello@robinhood.test>", labels: P, kind: "promotion",
    subject: "Get a free stock when you invite friends", text: "Invite friends and you both get a free stock. Terms apply. Unsubscribe." },

  // Newsletters.
  { id: "substack", from: "Lenny's Newsletter <lenny@substack.com>", labels: U, headers: UNSUB, kind: "newsletter",
    subject: "How the best PMs prioritize", text: "This week: a framework from 40 product leaders." },
  { id: "morning-brew", from: "Morning Brew <crew@morningbrew.com>", labels: U, headers: UNSUB, kind: "newsletter",
    subject: "☕ Fed holds rates", text: "Good morning. Here's what you need to know today." },
  { id: "tldr", from: "TLDR <dan@tldrnewsletter.com>", labels: U, headers: UNSUB, kind: "newsletter",
    subject: "TLDR Daily: Apple's new chip, OpenAI ships agents", text: "Top stories in tech, science and programming." },
  { id: "producthunt", from: "Product Hunt Daily <hello@digest.producthunt.test>", labels: U, headers: UNSUB, kind: "newsletter",
    subject: "Today's top launches", text: "The best new products, every day." },
  { id: "medium", from: "Medium Daily Digest <noreply@medium.com>", labels: U, kind: "newsletter",
    subject: "Stories picked for you: 'I quit my job to build an AI agent'", text: "Read on Medium." },

  // Automated notices.
  { id: "github", from: "GitHub <notifications@github.com>", labels: U, headers: { "List-Id": "remy <remy.HunchoBarney.github.com>" }, kind: "notification",
    subject: "Re: [HunchoBarney/remy] Keep Gmail marketing out of Needs you (PR #194)", text: "@capy approved these changes." },
  { id: "linkedin", from: "LinkedIn <messages-noreply@linkedin.com>", labels: ["CATEGORY_SOCIAL"], kind: "notification",
    subject: "You appeared in 14 searches this week", text: "See who's looking at your profile." },
  { id: "slack", from: "Slack <notification@slack.com>", labels: U, kind: "notification",
    subject: "[Acme] New messages from Nina Patel", text: "You have 3 unread messages in #growth." },
  { id: "google-signin", from: "Google <no-reply@accounts.google.test>", labels: U, kind: "notification",
    subject: "Security alert: New sign-in on Mac", text: "We noticed a new sign-in to your Google Account on a Mac device." },
  { id: "composio", from: "Google <no-reply@accounts.google.test>", labels: U, kind: "notification",
    subject: "Security alert", text: "Remy (Composio) was granted access to your Google Account." },
  { id: "instagram", from: "Instagram <no-reply@mail.instagram.com>", labels: ["CATEGORY_SOCIAL"], kind: "notification",
    subject: "simran.gill and 4 others liked your photo", text: "See your activity." },
  { id: "otp", from: "Stripe <support@stripe.test>", labels: U, kind: "notification",
    subject: "Your Stripe verification code", text: "482913 is your Stripe verification code." },
  { id: "venmo", from: "Venmo <venmo@venmo.com>", labels: U, kind: "notification",
    subject: "Arjun paid you $45.00", text: "Tahoe gas. Money credited to your Venmo balance." },

  // Look-alikes: marketing dressed as a commitment, and people writing like a company.
  { id: "trip-waiting", from: "Expedia <expedia@mail.expediamail.test>", labels: PROMO, headers: UNSUB, kind: "promotion",
    subject: "Your trip to Hawaii is waiting", text: "Prices for your saved search just dropped. Book now." },
  { id: "cart", from: "Best Buy <BestBuyInfo@emailinfo.bestbuy.test>", labels: PROMO, headers: UNSUB, kind: "promotion",
    subject: "Still thinking it over? Your cart is waiting", text: "Order by Dec 20 and it arrives by Christmas. Free shipping." },
  { id: "christmas-delivery", from: "Target <target@em.target.test>", labels: PROMO, headers: UNSUB, kind: "promotion",
    subject: "Order today, delivered by Christmas", text: "Thousands of gifts that ship fast. View in browser." },
  { id: "webinar", from: "Notion <team@makenotion.test>", labels: PROMO, headers: UNSUB, kind: "promotion",
    subject: "You're invited: Notion AI live demo", text: "Join our free webinar on Dec 15. Save your spot." },
  { id: "ticket-reminder-promo", from: "StubHub <stubhub@email.stubhub.test>", labels: PROMO, headers: UNSUB, kind: "promotion",
    subject: "Tickets you might like near San Francisco", text: "Recommended for you based on your activity." },
  { id: "survey", from: "Delta Air Lines <delta@survey.delta.test>", labels: U, headers: UNSUB, kind: "notification",
    subject: "How was your flight to Seattle?", text: "Tell us about your trip. It takes 3 minutes." },
  { id: "doctor-question", from: "Dr. Anita Chen <anita.chen@onemedical.test>", labels: P, kind: "person",
    subject: "Your lab results", text: "Your results look normal. Do you want to schedule a follow-up in March?" },
  { id: "known-from-work", from: "Priya Shah <priya.shah@acme.test>", known: true, labels: ["CATEGORY_PROMOTIONS"], kind: "person",
    subject: "Offsite agenda", text: "Draft agenda attached. Can you add your section by Wednesday?" },

  // Cold outreach from strangers.
  { id: "cold-agency", from: "Ryan Cole <ryan@growthly.test>", labels: P, kind: "outreach",
    subject: "Quick question, Alex", text: "Hope this finds you well. Our agency helps startups like Remy 3x their pipeline. Worth a 15-minute call next week?" },
  { id: "cold-followup", from: "Megan Hart <megan.hart@salesreach.test>", labels: P, kind: "outreach",
    subject: "Re: Remy + Salesreach", text: "Following up on my last email. Would love to show you how we help founders book more demos. Are you the right person?" },
  { id: "cold-seo", from: "Vikram <vikram@topseo.test>", labels: P, kind: "outreach",
    subject: "Your website ranking", text: "I came across remy.test and noticed a few SEO issues. I help companies increase your revenue with lead generation." },
  { id: "cold-dev", from: "Leah from DevCo <leah@devco.test>", labels: P, kind: "outreach",
    subject: "Partnership opportunity", text: "We build iOS apps for startups. Can I book a time on your calendar? calendly.com/leah-devco" },
];
