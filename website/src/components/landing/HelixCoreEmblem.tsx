interface HelixCoreEmblemProps {
  size?: number;
  className?: string;
  glowIntensity?: number;
}

export function HelixCoreEmblem({
  size = 96,
  className = '',
  glowIntensity = 0.5,
}: HelixCoreEmblemProps) {
  const clampedGlow = Math.max(0.2, Math.min(1, glowIntensity));

  return (
    <div
      className={`relative inline-flex items-center justify-center select-none ${className}`}
      style={{ width: size, height: size }}
    >
      {/* Ambient pulsing halo */}
      <div
        className="pointer-events-none absolute -inset-6 rounded-full transition-opacity duration-300"
        style={{
          background:
            'radial-gradient(circle, rgba(36,200,219,0.40) 0%, rgba(255,193,49,0.18) 48%, transparent 72%)',
          opacity: clampedGlow,
          filter: 'blur(12px)',
        }}
        aria-hidden="true"
      />

      {/* Rotating halo ring */}
      <svg
        viewBox="0 0 120 120"
        className="pointer-events-none absolute -inset-3 h-[calc(100%+24px)] w-[calc(100%+24px)] animate-helix-spin-slow"
        fill="none"
        aria-hidden="true"
      >
        <circle
          cx="60"
          cy="60"
          r="56"
          stroke="url(#helix-ring-grad)"
          strokeWidth="1.25"
          strokeDasharray="10 8"
          strokeOpacity="0.65"
        />
        <defs>
          <linearGradient id="helix-ring-grad" x1="0" y1="0" x2="120" y2="120">
            <stop offset="0%" stopColor="#24C8DB" />
            <stop offset="50%" stopColor="#6ee7f5" />
            <stop offset="100%" stopColor="#FFC131" />
          </linearGradient>
        </defs>
      </svg>

      {/* Main Helix double-helix emblem (Option B No Rungs — Crisp Flat) */}
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 64 64"
        width={size}
        height={size}
        fill="none"
        className="relative z-10 drop-shadow-[0_0_24px_rgba(36,200,219,0.4)]"
        aria-label="Helix Core"
      >
        <defs>
          <linearGradient id="helix-core-border" x1="4" y1="4" x2="60" y2="60" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#24C8DB" />
            <stop offset="50%" stopColor="#6ee7f5" stopOpacity="0.55" />
            <stop offset="100%" stopColor="#FFC131" />
          </linearGradient>
          <radialGradient id="helix-core-glow-cyan" cx="28%" cy="28%" r="50%">
            <stop offset="0%" stopColor="#24C8DB" stopOpacity="0.11" />
            <stop offset="100%" stopColor="#24C8DB" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="helix-core-glow-gold" cx="72%" cy="72%" r="50%">
            <stop offset="0%" stopColor="#FFC131" stopOpacity="0.09" />
            <stop offset="100%" stopColor="#FFC131" stopOpacity="0" />
          </radialGradient>
        </defs>
        <rect width="64" height="64" rx="16" fill="#0d1119" />
        <rect width="64" height="64" rx="16" fill="url(#helix-core-glow-cyan)" />
        <rect width="64" height="64" rx="16" fill="url(#helix-core-glow-gold)" />
        <rect
          x="1.75"
          y="1.75"
          width="60.5"
          height="60.5"
          rx="14.25"
          fill="none"
          stroke="url(#helix-core-border)"
          strokeOpacity="0.52"
          strokeWidth="2"
        />
        <g>
          {/* Strand 1 (Cyan) full */}
          <path
            d="M18.5 13.5 C18.5 23.5 45.5 23.5 45.5 32 C45.5 40.5 18.5 40.5 18.5 50.5"
            fill="none"
            stroke="#24C8DB"
            strokeWidth="5.4"
            strokeLinecap="round"
          />
          {/* Clean dark cutout + Strand 2 (Gold) passing OVER at upper crossing */}
          <path
            d="M40.5 19.5 C34 23 28 24 23.5 27.5"
            fill="none"
            stroke="#0d1119"
            strokeWidth="9.2"
            strokeLinecap="butt"
          />
          <path
            d="M45.5 13.5 C45.5 23.5 18.5 23.5 18.5 32 C18.5 40.5 45.5 40.5 45.5 50.5"
            fill="none"
            stroke="#FFC131"
            strokeWidth="5.4"
            strokeLinecap="round"
          />
          {/* Clean dark cutout + Strand 1 (Cyan) lower segment passing OVER at lower crossing */}
          <path
            d="M40.5 37.5 C34 40.5 28 41.5 23.5 45"
            fill="none"
            stroke="#0d1119"
            strokeWidth="9.2"
            strokeLinecap="butt"
          />
          <path
            d="M45.5 32 C45.5 40.5 18.5 40.5 18.5 50.5"
            fill="none"
            stroke="#24C8DB"
            strokeWidth="5.4"
            strokeLinecap="round"
          />
          {/* Crisp terminal accent nodes */}
          <circle cx="18.5" cy="13.5" r="3.8" fill="#24C8DB" />
          <circle cx="45.5" cy="50.5" r="3.8" fill="#FFC131" />
        </g>
      </svg>
    </div>
  );
}
