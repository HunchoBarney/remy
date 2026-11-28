import { StartClient } from "@tanstack/react-start/client";
import { StrictMode } from "react";
import { hydrateRoot } from "react-dom/client";
import { captureBillingHandoff } from "@/lib/billing-handoff";

captureBillingHandoff();

hydrateRoot(
  document,
  <StrictMode>
    <StartClient />
  </StrictMode>,
);
