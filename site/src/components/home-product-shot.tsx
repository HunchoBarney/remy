import { home } from "../../product-shots.json";

export const landingShotSizes =
  "(max-width: 760px) calc(100vw - 32px), (max-width: 1128px) calc(100vw - 48px), 1080px";
const dark = "(prefers-color-scheme: dark)";
const base = `/media/home-${home.revision.slice(0, 7)}`;
const shotSet = (theme: "light" | "dark") =>
  home.widths
    .map((width) => `${base}/${theme}-${width}.webp ${width}w`)
    .join(", ");

export const landingShotPreloads = (["light", "dark"] as const).map(
  (theme) => ({
    rel: "preload",
    as: "image",
    media: theme === "dark" ? dark : "(prefers-color-scheme: light)",
    imageSrcSet: shotSet(theme),
    imageSizes: landingShotSizes,
    fetchPriority: "high" as const,
  }),
);

export function HomeProductShot({
  sizes,
  className,
  priority = false,
}: {
  sizes: string;
  className: string;
  priority?: boolean;
}) {
  return (
    <picture>
      <source media={dark} srcSet={shotSet("dark")} sizes={sizes} />
      <img
        className={className}
        src={`${base}/light-1080.webp`}
        srcSet={shotSet("light")}
        sizes={sizes}
        width={home.width}
        height={home.height}
        alt="Remy Home showing a calendar, to-dos, active jobs and an email awaiting approval."
        loading={priority ? undefined : "lazy"}
        fetchPriority={priority ? "high" : undefined}
      />
    </picture>
  );
}
