import { expect, test } from "vitest"
import { cn } from "./utils"
import { buttonVariants } from "@/components/ui/button"

test("a named size keeps the text colour beside it", () => {
  expect(cn("text-foreground text-small")).toBe("text-foreground text-small")
  expect(cn("text-body text-muted-foreground")).toBe("text-body text-muted-foreground")
  expect(cn("text-small", "text-body")).toBe("text-body")
  expect(cn("rounded-lg", "rounded-row")).toBe("rounded-row")
})

test("a button keeps its text colour at every size", () => {
  for (const size of ["xs", "sm", "default", "lg"] as const) expect(cn(buttonVariants({ variant: "pill", size })).split(" ")).toContain("text-foreground")
})
