/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md ("Quick prompts").
 *
 * What the tenant file says about quick prompts (LOR-762), read from `TENANT_QUICK_PROMPTS`, which `render-env.mjs` writes only
 * where `features.quickPrompts` is on: `{ max, model, fallback }`. `max` is the most prompts one person is shown, `model` the
 * reference (`<provider id>/<model id>`) of the model that writes them, `fallback` the fixed prompts for a person with no history.
 * Absent or unreadable, the feature is off: the route answers 404, no job runs and the screen draws nothing.
 */

/** The same ceiling and length the tenant schema holds (`QUICK_PROMPTS_MAX`, `QUICK_PROMPT_CHARS` in `src/tenant/tenant.mjs`). */
const MAX_PROMPTS = 8;
const PROMPT_CHARS = 120;

/** @type {{ raw: string | undefined, value: object | null }} */
let cached = { raw: undefined, value: null };

/** The quick prompts' settings, or null when the feature is off. Read per call (a test flips the variable), parsed once per value. */
function quickPromptsConfig() {
  const raw = process.env.TENANT_QUICK_PROMPTS;
  if (cached.raw === raw) {
    return cached.value;
  }
  let value = null;
  if (typeof raw === 'string' && raw.trim() !== '') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const max = Number.isInteger(parsed.max)
          ? Math.min(Math.max(parsed.max, 1), MAX_PROMPTS)
          : 4;
        const fallback = (Array.isArray(parsed.fallback) ? parsed.fallback : [])
          .filter((text) => typeof text === 'string' && text.trim() !== '')
          .map((text) => text.trim().slice(0, PROMPT_CHARS))
          .slice(0, MAX_PROMPTS);
        value = {
          max,
          model: typeof parsed.model === 'string' && parsed.model !== '' ? parsed.model : null,
          fallback,
        };
      }
    } catch {
      value = null;
    }
  }
  cached = { raw, value };
  return value;
}

const isQuickPromptsEnabled = () => quickPromptsConfig() != null;

module.exports = { MAX_PROMPTS, PROMPT_CHARS, quickPromptsConfig, isQuickPromptsEnabled };
