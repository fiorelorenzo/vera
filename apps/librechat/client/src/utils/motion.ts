/**
 * The product's motion tokens (LOR-1017): 120ms interactive, 200ms fold or enter, 300ms panel frame.
 * One source, `packages/client/src/theme/utils/motion.js`, which the Tailwind preset reads too. Imported by path and not
 * through `@librechat/client`, so specs that replace that package with a small stub still get the real values.
 */
export { motion } from '../../../packages/client/src/theme/utils/motion';
