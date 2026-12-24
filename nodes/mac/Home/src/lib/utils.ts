import { createCn } from "cn/config"

/** Merges class names. It knows the sizes index.css names; without them it takes `text-body` for a colour and drops the real one. */
export const cn = createCn({
  extend: {
    theme: {
      text: ["xxs", "meta", "small", "body", "lead", "display"],
      radius: ["control", "row", "card", "sheet"],
      ease: ["out-strong", "drawer"],
    },
  },
})
