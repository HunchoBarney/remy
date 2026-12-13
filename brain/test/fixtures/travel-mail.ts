/** Synthetic travel and ticket emails for card tests. Every name, code and address here is invented. */
export const sent = Date.parse("2026-12-01T18:00:00Z");

export const flightMail = {
  id: "gmail:fx-flight", at: sent, subject: "Booking confirmation: Vancouver to San Francisco",
  text: "Your trip is confirmed. Booking reference: QX7K2M. "
    + "Outbound: Fri, Dec 18, 2026 AC 563 YVR → SFO Depart 7:05 AM Arrive 9:31 AM. "
    + "Return: Mon, Dec 21, 2026 AC 568 SFO → YVR Depart 6:40 PM Arrive 8:59 PM. "
    + "Passenger: Test Traveller. Online check-in opens 24 hours before departure.",
};

export const carMail = {
  id: "gmail:fx-car", at: sent + 60_000, subject: "Your Hertz reservation is confirmed",
  text: "Thanks for booking with Hertz. Confirmation number: H48211907. Pick-up location: San Francisco International Airport (SFO). "
    + "Pick-up: Fri, Dec 18, 2026 at 10:00 AM. Return: Mon, Dec 21, 2026 at 4:00 PM. Vehicle: Midsize SUV or similar.",
};

export const hotelMail = {
  id: "gmail:fx-hotel", at: sent + 120_000, subject: "Your stay at Hotel Juniper Bay is confirmed",
  text: "Reservation confirmed. Confirmation #: 77301459. Check-in: Friday, December 18, 2026 from 3:00 PM. "
    + "Check-out: Monday, December 21, 2026 by 11:00 AM. 3 nights, 1 room.",
};

export const ticketMail = {
  id: "gmail:fx-tickets", at: sent + 180_000, subject: "Your Walt Disney World tickets",
  text: "Thank you for your order. Order number: WDW55120. 2-Day Park Tickets, valid Sat, Jan 9, 2027 – Sun, Jan 10, 2027. "
    + "Park: Magic Kingdom. Show the tickets in the app at the gate.",
};

export const concertMail = {
  id: "gmail:fx-concert", at: sent, subject: "Your tickets for Northern Lights Orchestra",
  text: "Order confirmed. Event: Northern Lights Orchestra. Date: Sat, Dec 12, 2026 7:30 PM. Venue: Orpheum Theatre. Doors open 6:30 PM.",
};

export const cancelledMail = {
  id: "gmail:fx-cancelled", at: sent, subject: "Your flight has been cancelled",
  text: "We're sorry: your booking QX7K2M has been cancelled. Fri, Dec 18, 2026 AC 563 YVR → SFO Depart 7:05 AM Arrive 9:31 AM.",
};

export const saleMail = {
  id: "gmail:fx-sale", at: sent, subject: "Fly to Hawaii from $199",
  text: "Book now: YVR → HNL from $199 each way. Sale ends Dec 5, 2026. Travel Jan 6 – Mar 31.",
};

export const changedMail = {
  id: "gmail:fx-changed", at: sent, subject: "Schedule change for your trip",
  text: "Your itinerary has changed. Your flight was scheduled Fri, Dec 18, 2026 AC 563 YVR → SFO Depart 6:00 AM Arrive 8:25 AM. "
    + "New schedule: Fri, Dec 18, 2026, Air Canada flight AC 563, Vancouver (YVR) to San Francisco (SFO), departs 7:05 AM, arrives 9:31 AM. Confirmation: QX7K2M.",
};

export const billMail = {
  id: "gmail:fx-bill", at: sent, subject: "Your December internet bill",
  text: "Your December statement is ready. Amount due: $48.00 by Dec 17, 2026. Auto-pay is off for this account.",
};

export const appointmentMail = {
  id: "gmail:fx-dentist", at: sent, subject: "Appointment confirmed",
  text: "Your appointment with Dr. Rivera Dental is confirmed for Tue, Dec 8, 2026 at 2:30 PM. Location: 100 Example Street, Suite 4. "
    + "Please arrive 10 minutes early. Cancellations need 24 hours notice.",
};

export const renewalMail = {
  id: "gmail:fx-renewal", at: sent, subject: "Your Streamly subscription renews soon",
  text: "Your annual plan renews on Dec 20, 2026 for $119.99. Auto-pay is on. Manage your plan in account settings.",
};
