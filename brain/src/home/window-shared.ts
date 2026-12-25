import type { Followup } from "../bot-followups.ts";
import type { ContactWork, KnownName } from "../contacts.ts";
import type { ReadCheck } from "../feed.ts";
import type { OpenMail, RecentMail } from "../recent-mail.ts";
import type { RequestContext } from "./types.ts";

export type { WindowMessage as WindowInputMessage } from "./types.ts";

export type WindowFeedResult = {
  items: unknown[];
  mail?: RecentMail[];
  mail_more?: true;
  at: number;
  partial?: string[];
  reading?: string[];
  checks?: ReadCheck[];
  updates?: string[];
  updates_discarded?: true;
  contacts?: ContactWork[];
  names?: KnownName[];
  waitingOn?: Followup[];
  botRevision?: number;
};

export interface WindowContext {
  ws: WebSocket;
  send: (reply: Record<string, unknown>) => void;
  home: string | undefined;
  install: string | undefined;
  node: string | undefined;
  timeZone: string;
  mailActions: boolean;
  generation: number;
  inventory: string | undefined;
  withdrawal: RequestContext["withdrawal"];
  admission: RequestContext["admission"];
  botLive: RequestContext["botLive"];
  inventoryRequest: { order: number; generation: number } | undefined;
  getOpenMail(): OpenMail[];
  feedForWindow(kinds?: string[], reportFailure?: boolean, retry?: boolean, includeContacts?: boolean, digest?: boolean): Promise<WindowFeedResult>;
}
