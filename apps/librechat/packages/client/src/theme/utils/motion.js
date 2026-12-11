/**
 * The product's motion tokens (LOR-1017), the one place a duration or an easing is named.
 *
 * Plain CommonJS so the Tailwind preset can read it and components can import it. The CSS side lives in
 * `client/src/style.css` as `--motion-*` custom properties; `motion.spec.ts` fails if the two ever differ.
 *
 *   fast   120ms  interactive feedback: hover, press, a pending mark appearing
 *   enter  200ms  a fold, a fade, an element entering or leaving
 *   panel  300ms  a panel or drawer frame, on the `panel` easing
 *
 * Under `prefers-reduced-motion: reduce` nothing moves: the Tailwind `motion-safe:` variants, the CSS media query and
 * the app root's `MotionConfig reducedMotion="user"` (framer-motion) all stand down.
 */
const motion = {
  fastMs: 120,
  enterMs: 200,
  panelMs: 300,
  /** Decelerating, but it settles rather than crawls. */
  panelEasing: 'cubic-bezier(0.32, 0.72, 0, 1)',
  enterEasing: 'cubic-bezier(0, 0, 0.2, 1)',
  exitEasing: 'cubic-bezier(0.4, 0, 1, 1)',
};

module.exports = { motion };
