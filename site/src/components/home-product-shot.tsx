import { home } from "../../product-shots.json";

export const landingShotSizes =
  "(max-width: 760px) calc(100vw - 32px), (max-width: 1128px) calc(100vw - 48px), 1080px";
const base = `/media/home-${home.revision.slice(0, 7)}`;
const shotSet = home.widths
  .map((width) => `${base}/light-${width}.webp ${width}w`)
  .join(", ");

/** The site is light on every page, so Home is always the light render. */
export const landingShotPreloads = [
  {
    rel: "preload",
    as: "image",
    imageSrcSet: shotSet,
    imageSizes: landingShotSizes,
    fetchPriority: "high" as const,
  },
];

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
    <img
      className={className}
      src={`${base}/light-1080.webp`}
      srcSet={shotSet}
      sizes={sizes}
      width={home.width}
      height={home.height}
      alt="Remy Home showing a calendar, to-dos, active jobs and an email awaiting approval."
      loading={priority ? undefined : "lazy"}
      fetchPriority={priority ? "high" : undefined}
    />
  );
}
