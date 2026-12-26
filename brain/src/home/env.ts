import type { Directory } from "./directory.ts";
import type { PhoneLine } from "./phone-line.ts";
import type { SharedEnv } from "./types.ts";

export interface Env extends SharedEnv {
  /** The owner's phone line (src/phone/), one object apart from his home so a call's sound never waits on it. */
  PHONE_LINE?: DurableObjectNamespace<PhoneLine>;
  DIRECTORY: DurableObjectNamespace<Directory>;
}
