import { Component, lazy, useLayoutEffect, type ComponentType, type ReactNode } from "react"
import { RotateCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { afterHome } from "./later"

const failed = new Set<() => void>()
let landed: (() => void) | undefined

/**
 * lazy(), except that a view whose chunk failed to load can ask for it again: React keeps a failed lazy() failed, so
 * Retry swaps in a fresh one for each view that failed. Each loads once Home is on screen, and a loaded one opens at
 * once: given a promise, even a settled one, React would show an empty view first and hold it for up to 300 ms.
 */
export function retryableLazy<P extends object>(load: () => Promise<{ default: ComponentType<P> }>) {
  let ready: { default: ComponentType<P> } | undefined
  const fetch = afterHome(async () => ready = await load())
  const make = () => lazy(() => ready ? { then: (open: (view: typeof ready) => void) => open(ready) } as Promise<typeof ready> : fetch().catch((error: unknown) => {
    failed.add(reset)
    throw error
  }))
  let current = make()
  const reset = () => { current = make() }
  return function RetryableView(props: P) {
    const View = current
    useLayoutEffect(() => {
      const land = landed
      landed = undefined
      land?.()
    }, [])
    return <View {...props} />
  }
}

function reloadFailed() {
  failed.forEach((reset) => reset())
  failed.clear()
}

type BoundaryProps = { children: ReactNode; onRetry?: () => void; onLoaded?: () => void }

/**
 * Keeps the shell and sidebar when the open view can't load or render, with a Retry that loads it again. Each view
 * mounts its own boundary, so opening a view whose chunk failed earlier tries it once more before showing the row.
 * `onRetry` holds focus somewhere stable before the Retry button goes away, and `onLoaded` hands it to the view once
 * the view is back: after its chunk commits, or straight away when it was a render error.
 */
export class ViewBoundary extends Component<BoundaryProps, { error: boolean }> {
  state = { error: false }

  constructor(props: BoundaryProps) {
    super(props)
    reloadFailed()
  }

  static getDerivedStateFromError() {
    return { error: true }
  }

  componentDidCatch() {
    landed = undefined
  }

  retry = () => {
    const chunk = failed.size > 0
    this.props.onRetry?.()
    reloadFailed()
    if (chunk) landed = this.props.onLoaded
    this.setState({ error: false }, chunk ? undefined : this.props.onLoaded)
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <div className="px-5 py-4">
        <div className="flex items-center justify-between gap-2 px-3 text-small text-muted-foreground">
          <span role="alert" className="min-w-0 wrap-anywhere">Couldn’t load this view</span>
          <Button size="xs" variant="ghost" onClick={this.retry}><RotateCw /> Retry</Button>
        </div>
      </div>
    )
  }
}
