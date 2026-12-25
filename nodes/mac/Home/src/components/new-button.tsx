import { type ComponentProps, createContext, forwardRef, useContext } from "react"
import { Plus } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

/** On where ⌘N does what the area's New button does. */
export const NewKeys = createContext(false)

/** What starts something new, at the top of an area's left column. `small` is the plus alone, where there is no room for the column. */
export const NewButton = forwardRef<HTMLButtonElement, Omit<ComponentProps<typeof Button>, "children"> & { label: string; small?: boolean }>(function NewButton({ label, small, className, ...props }, ref) {
  const title = useContext(NewKeys) ? `${label} (⌘N)` : small ? label : undefined
  return small
    ? <Button ref={ref} variant="ghost" size="icon-sm" aria-label={label} title={title} className={cn("shrink-0 rounded-full", className)} {...props}><Plus /></Button>
    : <Button ref={ref} variant="pill" title={title} className={cn("w-full shrink-0 rounded-full", className)} {...props}><Plus />{label}</Button>
})
