import type { ReactNode } from 'react';
import { MotionConfig } from 'framer-motion';

/**
 * The app root's motion setting (LOR-1017): every framer-motion animation (the 2FA phases, Badge, Tooltip) follows
 * `prefers-reduced-motion`. Under `reduce` transforms and layout animations jump to their end state; opacity may still
 * fade, which the design allows (nothing travels).
 */
export default function ReducedMotion({ children }: { children: ReactNode }) {
  return <MotionConfig reducedMotion="user">{children}</MotionConfig>;
}
