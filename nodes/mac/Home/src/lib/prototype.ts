import { useSyncExternalStore } from "react"

export type WeatherVariant = "card" | "line"

const state = { weather: "card" as WeatherVariant }
const listeners = new Set<() => void>()
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }
const set = (next: Partial<typeof state>) => { Object.assign(state, next); listeners.forEach((l) => l()) }

export const setWeatherVariant = (weather: WeatherVariant) => set({ weather })
export const useWeatherVariant = () => useSyncExternalStore(subscribe, () => state.weather)
