// Why a task hasn't begun and its place in line. Create gets these words from here through the brain, and On this Mac makes them itself.
const ordinal = (n: number) => `${n}${["th", "st", "nd", "rd"][n % 100 > 10 && n % 100 < 14 ? 0 : n % 10] ?? "th"}`;
export const inLine = (position: number) => `${ordinal(position)} in line`;
export const waitsBecause = (position: number, why: unknown) => `${why === "memory" ? "This Mac is low on memory" : "Other tasks are running"} · ${inLine(position)}`;
