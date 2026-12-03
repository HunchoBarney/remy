/** Remy's mark wherever it stands still: JARA-65's adaptive web logo, which
 * follows the system light or dark appearance on its own. */
export function Logo({
  size = 24,
  className = "",
}: {
  size?: number;
  className?: string;
}) {
  return (
    <img
      src="/logo.svg"
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      className={className}
    />
  );
}
