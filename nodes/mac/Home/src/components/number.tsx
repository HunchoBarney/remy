import { later } from "./later"

/** A count that rolls to its next value. Until that code is here, the plain number. */
export const Rolling = later<{ value: number }>(() => import("@number-flow/react").then((m) => m.default), ({ value }) => value.toLocaleString("en-US"))
