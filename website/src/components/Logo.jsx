export default function Logo({ size = 28 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <defs>
        <linearGradient id="kr-logo-g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#2dd4bf" />
          <stop offset="1" stopColor="#34d399" />
        </linearGradient>
      </defs>
      <path
        d="M32 3 58 17v30L32 61 6 47V17Z"
        fill="none"
        stroke="url(#kr-logo-g)"
        strokeWidth="5"
        strokeLinejoin="round"
      />
      <path
        d="M22 20v24M22 32l18-12M24 34l16 10"
        fill="none"
        stroke="url(#kr-logo-g)"
        strokeWidth="5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
