import { CSSProperties } from 'react';

interface IconProps {
  size?: number;
  style?: CSSProperties;
  className?: string;
}

const base = (size: number) => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.9,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  style: { display: 'block', flexShrink: 0 },
});

export function IconCodex({ size = 14, style, className }: IconProps) {
  return (
    <svg {...base(size)} style={{ ...base(size).style, ...style }} className={className}>
      <polyline points="6 8 11 12 6 16" strokeWidth="2.2" />
      <line x1="12.5" y1="16" x2="18.5" y2="16" strokeWidth="2.2" />
    </svg>
  );
}

export function IconClaude({ size = 14, style, className }: IconProps) {
  return (
    <svg {...base(size)} style={{ ...base(size).style, ...style }} className={className}>
      <line x1="12" y1="3.5" x2="12" y2="20.5" strokeWidth="2.1" />
      <line x1="4.6" y1="7.8" x2="19.4" y2="16.2" strokeWidth="2.1" />
      <line x1="19.4" y1="7.8" x2="4.6" y2="16.2" strokeWidth="2.1" />
    </svg>
  );
}

export function IconChevronLeft({ size = 18, style, className }: IconProps) {
  return (
    <svg {...base(size)} style={{ ...base(size).style, ...style }} className={className}>
      <polyline points="15 18 9 12 15 6" />
    </svg>
  );
}

export function IconChevronRight({ size = 16, style, className }: IconProps) {
  return (
    <svg {...base(size)} style={{ ...base(size).style, ...style }} className={className}>
      <polyline points="9 18 15 12 9 6" />
    </svg>
  );
}

export function IconChevronDown({ size = 14, style, className }: IconProps) {
  return (
    <svg {...base(size)} style={{ ...base(size).style, ...style }} className={className}>
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}

export function IconClose({ size = 16, style, className }: IconProps) {
  return (
    <svg {...base(size)} style={{ ...base(size).style, ...style }} className={className}>
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  );
}

export function IconRefresh({ size = 16, style, className }: IconProps) {
  return (
    <svg {...base(size)} style={{ ...base(size).style, ...style }} className={className}>
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <polyline points="21 3 21 9 15 9" />
    </svg>
  );
}

export function IconSearch({ size = 16, style, className }: IconProps) {
  return (
    <svg {...base(size)} style={{ ...base(size).style, ...style }} className={className}>
      <circle cx="11" cy="11" r="7" />
      <line x1="21" y1="21" x2="16.65" y2="16.65" />
    </svg>
  );
}

export function IconGlobe({ size = 16, style, className }: IconProps) {
  return (
    <svg {...base(size)} style={{ ...base(size).style, ...style }} className={className}>
      <circle cx="12" cy="12" r="9" />
      <line x1="3.6" y1="9" x2="20.4" y2="9" />
      <line x1="3.6" y1="15" x2="20.4" y2="15" />
      <path d="M12 3a13.5 13.5 0 0 1 0 18M12 3a13.5 13.5 0 0 0 0 18" />
    </svg>
  );
}

export function IconCpu({ size = 16, style, className }: IconProps) {
  return (
    <svg {...base(size)} style={{ ...base(size).style, ...style }} className={className}>
      <rect x="5" y="5" width="14" height="14" rx="3" />
      <rect x="9" y="9" width="6" height="6" rx="1" />
    </svg>
  );
}

export function IconFolder({ size = 16, style, className }: IconProps) {
  return (
    <svg {...base(size)} style={{ ...base(size).style, ...style }} className={className}>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </svg>
  );
}

export function IconFileDiff({ size = 16, style, className }: IconProps) {
  return (
    <svg {...base(size)} style={{ ...base(size).style, ...style }} className={className}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <polyline points="14 3 14 8 19 8" />
      <line x1="9" y1="13" x2="15" y2="13" />
      <line x1="9" y1="17" x2="13" y2="17" />
    </svg>
  );
}

export function IconCode({ size = 16, style, className }: IconProps) {
  return (
    <svg {...base(size)} style={{ ...base(size).style, ...style }} className={className}>
      <polyline points="8 7 3 12 8 17" />
      <polyline points="16 7 21 12 16 17" />
      <line x1="13.5" y1="5" x2="10.5" y2="19" />
    </svg>
  );
}

export function IconBranch({ size = 13, style, className }: IconProps) {
  return (
    <svg {...base(size)} style={{ ...base(size).style, ...style }} className={className}>
      <line x1="6" y1="3" x2="6" y2="15" />
      <circle cx="18" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <path d="M18 9a9 9 0 0 1-9 9" />
    </svg>
  );
}

export function IconArchive({ size = 14, style, className }: IconProps) {
  return (
    <svg {...base(size)} style={{ ...base(size).style, ...style }} className={className}>
      <rect x="3" y="4" width="18" height="4" rx="1" />
      <path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8" />
      <line x1="10" y1="12" x2="14" y2="12" />
    </svg>
  );
}

export function IconCopy({ size = 14, style, className }: IconProps) {
  return (
    <svg {...base(size)} style={{ ...base(size).style, ...style }} className={className}>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

export function IconEdit({ size = 14, style, className }: IconProps) {
  return (
    <svg {...base(size)} style={{ ...base(size).style, ...style }} className={className}>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />
    </svg>
  );
}

export function IconPlus({ size = 18, style, className }: IconProps) {
  return (
    <svg {...base(size)} style={{ ...base(size).style, ...style }} className={className}>
      <line x1="12" y1="5" x2="12" y2="19" />
      <line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  );
}

export function IconCheck({ size = 14, style, className }: IconProps) {
  return (
    <svg {...base(size)} style={{ ...base(size).style, ...style }} className={className}>
      <polyline points="20 6 9 17 4 12" strokeWidth="2.2" />
    </svg>
  );
}

export function IconAlert({ size = 15, style, className }: IconProps) {
  return (
    <svg {...base(size)} style={{ ...base(size).style, ...style }} className={className}>
      <circle cx="12" cy="12" r="9" />
      <line x1="12" y1="8" x2="12" y2="12.5" />
      <circle cx="12" cy="16" r="0.8" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconShield({ size = 13, style, className }: IconProps) {
  return (
    <svg {...base(size)} style={{ ...base(size).style, ...style }} className={className}>
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
    </svg>
  );
}
