export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 64" className={className} aria-hidden>
      <defs>
        <linearGradient id="hark-logo" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#7dd3fc" />
          <stop offset="1" stopColor="#346bf1" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="14" fill="#0a0a0a" />
      <circle cx="32" cy="32" r="18.5" fill="none" stroke="url(#hark-logo)" strokeWidth="4.8" />
      <circle cx="32" cy="32" r="5.4" fill="#f5f5f5" />
    </svg>
  );
}
