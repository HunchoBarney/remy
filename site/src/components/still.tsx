type StillProps = {
  /** Base path under /media without the scheme suffix, e.g. "island-working". */
  name: string;
  width: number;
  height: number;
  alt: string;
  className?: string;
};

/** A product still in the visitor's colour scheme, lazily loaded. */
export function Still({
  name,
  width,
  height,
  alt,
  className = "",
}: StillProps) {
  return (
    <picture>
      <source
        media="(prefers-color-scheme: dark)"
        srcSet={`/media/${name}.dark.jpg`}
      />
      <img
        src={`/media/${name}.light.jpg`}
        width={width}
        height={height}
        alt={alt}
        loading="lazy"
        decoding="async"
        className={`block h-full w-full ${className}`}
      />
    </picture>
  );
}
