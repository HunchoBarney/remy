import { Component, lazy, type ComponentType, type ReactNode } from "react"
import { RotateCw } from "lucide-react"
import { Button } from "@/components/ui/button"

const failed = new Set<() => void>()

/**
 * lazy(), except that a view whose chunk failed to load can ask for it again: React keeps a failed lazy() failed, so
 * Retry swaps in a fresh one for each view that failed.
 */
export function retryableLazy<P extends object>(load: () => Promise<{ default: ComponentType<P> }>) {
  const make = () => lazy(() => load().catch((error: unknown) => {
    failed.add(reset)
    throw error
  }))
  let current = make()
  const reset = () => { current = make() }
  return function RetryableView(props: P) {
    const View = current
    return <View {...props} />
  }
}

function reloadFailed() {
  failed.forEach((reset) => reset())
  failed.clear()
}

/**
 * Keeps the shell and sidebar when the open view can't load or render, with a Retry that loads it again. Each view
 * mounts its own boundary, so opening a view whose chunk failed earlier tries it once more before showing the row.
 * `onRetry` gets focus somewhere stable before the Retry button goes away.
 */
export class ViewBoundary extends Component<{ children: ReactNode; onRetry?: () => void }, { error: boolean }> {
  state = { error: false }

  constructor(props: { children: ReactNode; onRetry?: () => void }) {
    super(props)
    reloadFailed()
  }

  static getDerivedStateFromError() {
    return { error: true }
  }

  retry = () => {
    this.props.onRetry?.()
    reloadFailed()
    this.setState({ error: false })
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
