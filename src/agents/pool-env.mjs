// What omp in a container is given to spend the person's accounts of the subscription pool (LOR-811): the agents' relay's origin and the run's own token, by the names
// it reads. The relay is `src/services/dispatch/agent-relay.mjs`; the token is bound to the run and its person and is never the proxy's key, and no prefix goes into any of it.
// A value reaches the container by NAME (`agent-container.mjs`): it is in the supervisor's environment and the docker CLI's, never in an argument or a file.

/**
 * The environment that points omp at the relay. It reads its Anthropic provider's pair for the Claude plan; for the ChatGPT plan its bundled OpenAI provider ignores
 * `OPENAI_BASE_URL`, so it is given a provider of its own in a `models.yml` (`ompPoolProvider`) that reads the token from `RELAY_API_KEY`.
 *
 * @param {{ origin: string, token: string, services: string[] }} relay
 * @returns {Record<string, string>}
 */
export function relayEnv({ origin, token, services }) {
  return {
    ...(services.includes("claude") ? { ANTHROPIC_BASE_URL: origin, ANTHROPIC_API_KEY: token } : {}),
    ...(services.includes("codex") ? { [OMP_RELAY_KEY_ENV]: token } : {}),
  };
}

/**
 * The environment variables that make omp bill an API key or a token of its own instead of a subscription. A run that is given the person's pool account (through the relay) is not also
 * given these: what somebody gave on purpose is what the run spends, never silently the installation's key beside it. A run with no pool account keeps them (API keys keep working).
 */
export const KEY_ENV_NAMES = Object.freeze(["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "OPENAI_CODEX_OAUTH_TOKEN"]);

/** The variable omp's pool provider reads its token from (not `ASSISTANT_*`: the agents guard refuses those names in a container). */
export const OMP_RELAY_KEY_ENV = "RELAY_API_KEY";
/** The provider omp is given for the ChatGPT plan, and the name its models are chosen by (`pool-chatgpt/<model id>`). */
export const OMP_POOL_PROVIDER = "pool-chatgpt";

/**
 * omp's `models.yml` for a person's ChatGPT account: one custom provider on the OpenAI Responses wire at the relay, the token read from `RELAY_API_KEY`, and the models the tenant's ChatGPT
 * plan offers (`ids`). Staged read-only beside the run's omp configuration and linked into omp's agent directory at start (`harnesses.mjs`), since the agent directory itself is the container's own.
 * @param {{ origin: string, chatgptModels: string[] }} relay
 */
export function ompPoolProvider(relay) {
  const models = relay.chatgptModels.map((id) => `      - id: ${JSON.stringify(id)}\n        name: ${JSON.stringify(id)}\n        contextWindow: 272000\n        maxTokens: 32000\n        reasoning: true\n        input: [text, image]\n`).join("");
  return `providers:\n  ${OMP_POOL_PROVIDER}:\n    baseUrl: ${JSON.stringify(`${relay.origin}/v1`)}\n    apiKey: ${OMP_RELAY_KEY_ENV}\n    api: openai-responses\n    models:\n${models}`;
}
