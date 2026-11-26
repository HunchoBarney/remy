/** The Cua driver's agent cursor (cursor-overlay/assets/build_default_theme.py,
 * MIT, © 2025 Cua AI, Inc.): its path on a 128 canvas, the eight-stroke glow
 * and the 5-unit white edge, drawn in the agent's session colour. */
export const CURSOR_PATH =
  "M55 30C48 28 42 33 43 41C43 41 64 98 64 98C67 106 73 106 77 99C77 99 86 79 86 79C88 75 91 72 95 70C95 70 108 63 108 63C115 59 114 53 107 50C107 50 55 30 55 30Z";
const GLOW = [
  [44, 2],
  [36, 2.4],
  [29, 3],
  [23, 3.8],
  [18, 4.8],
  [14, 6],
  [10, 7.5],
  [7, 9.5],
] as const;

export function CuaCursor({
  color,
  size,
  className,
  style,
}: {
  color: string;
  size?: number | string;
  className?: string;
  style?: React.CSSProperties;
}) {
  return (
    <svg
      viewBox="0 0 128 128"
      width={size}
      height={size}
      className={className}
      style={style}
      aria-hidden="true"
      overflow="visible"
    >
      {GLOW.map(([width, opacity]) => (
        <path
          key={width}
          d={CURSOR_PATH}
          fill="none"
          stroke={color}
          strokeWidth={width}
          strokeOpacity={opacity / 100}
          strokeLinejoin="round"
        />
      ))}
      <path
        d={CURSOR_PATH}
        fill={color}
        stroke="#fff"
        strokeWidth="5"
        strokeLinejoin="round"
      />
    </svg>
  );
}
