// The root voice's personality (LOR-1011; `docs/design/DECISIONS.md`, 2026-12-01, "Which face, where, and its character":
// "The personality is calm and precise"). Three plain strings and a few words the face says, from `persona.personality` in
// the tenant file, read by the prompt (`render-prompt.mjs`) and by the head's status lines (`render-env.mjs`, `TENANT_FACE`).
//
// The product ships a neutral default, so a tenant that writes nothing still has a root voice with a character, and a tenant
// that writes one field keeps the default of the others. It names no person and no installation.

/** The most traits a tenant lists: a character is a few words, and the prompt must stay short. */
export const PERSONALITY_TRAITS_MAX = 5;

export const DEFAULT_PERSONALITY = Object.freeze({
  tone: "calm and precise",
  traits: Object.freeze(["attentive", "plain-spoken", "unhurried"]),
  // How a status line speaks: what the voice says it is doing while it works, and the words the face shows.
  status: "short and in the present tense, one plain sentence with no exclamation mark and no filler",
});

/** "a", "a and b", "a, b and c". */
function list(words) {
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/**
 * The paragraph the prompt carries for the voice that is the assistant itself: its tone, its traits and how its status lines
 * speak. A client voice has none: it speaks as the client's own voice, not as the installation's persona.
 *
 * @param {{ tone: string, traits: string[], status: string }} personality
 * @returns {string}
 */
export function mannerOf({ tone, traits, status }) {
  return `Your manner is ${tone}. You are ${list(traits)}. What you say you are doing while you work is ${status}.`;
}
