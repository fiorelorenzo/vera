import {
  HookRegistry,
  createToolPolicyHook,
  TOOL_APPROVAL_EXECUTION_SCOPE_CONFIG_KEY,
} from '@librechat/agents';
import type { TToolApprovalPolicy } from 'librechat-data-provider';
import type { HookCallback } from '@librechat/agents';
import type { ResolvedToolApprovalHook, ToolApprovalHookContext } from './hooks';
import type { MCPToolAlias } from '~/tools/classification';
import type { EditedCall } from './edited';
import { editedNote } from './edited';
import type { TextWriter } from '../writer';
import { isHITLEnabled, mapToolApprovalPolicy } from './policy';
import type { ToolHolder } from './unknownTool';
import { createRunToolCatalog, createUnknownToolHook } from './unknownTool';
import { lateServerAsk } from './lateServers';
import { buildToolRefusals, buildToolApprovalHooks } from './hooks';
import { createAskCallsHook, createReadCallsHook, withCallRuleAllows } from './readCalls';
import { WRITER_HOOK_TIMEOUT_MS } from '../writer/writer';
import { PRESENT_TOOL_NAME } from './present';
import { createToolWatchHook, toolWatchAsks } from './watch';
import { isChatFree, isChatFreeByName } from './chat';
import { EDIT_FILE_TOOL_NAME } from '../tools';
import { normalizeEditArgs } from '../edits';

/** Stable across resumes; the job epoch separates edits that reuse a response id. */
export function buildToolApprovalExecutionConfig(
  responseMessageId: string,
  jobCreatedAt?: number,
): { [TOOL_APPROVAL_EXECUTION_SCOPE_CONFIG_KEY]: string } {
  return {
    [TOOL_APPROVAL_EXECUTION_SCOPE_CONFIG_KEY]: JSON.stringify([
      responseMessageId,
      jobCreatedAt ?? null,
    ]),
  };
}

/**
 * The HITL fragment spread onto a `RunConfig` when tool approval is enabled.
 *
 * The policy hooks apply to every caller. Only callers that support pause/resume
 * also attach the `humanInTheLoop` switch and the durable checkpointer.
 * The checkpointer is resolved separately (it's an async, process-wide singleton)
 * and merged into `graphConfig.compileOptions` at the call site.
 */
export interface HITLRunWiring {
  humanInTheLoop: { enabled: true };
  hooks: HookRegistry;
  /** Adds aliases discovered while a lazy subagent resolves. */
  addMCPToolAliases: (
    aliases: readonly MCPToolAlias[],
    policy: TToolApprovalPolicy | undefined,
  ) => void;
  /** Adds the tools of a lazily resolved subagent (and its eager children) to those the run can call. */
  addResolvedAgent: (agent: ToolHolder) => void;
}

/** TENANT-ONLY: `policy` with `toolName` allowed by name, which its `deny` and `ask` lists still outrank. */
const allowing = (
  policy: TToolApprovalPolicy | undefined,
  toolName: string,
): TToolApprovalPolicy => ({ ...policy, allow: [...(policy?.allow ?? []), toolName] });

/**
 * TENANT-ONLY: whether some call of `toolName` could run with no approval card, judged by its name alone, as
 * `buildHITLRunWiring` judges a call: the policy, what the product runs free in a chat, a connector nobody looked at since
 * it changed (`known` are the connectors the run's configuration names). What a call's arguments decide is left to the call.
 */
export async function canRunWithoutCard(
  policy: TToolApprovalPolicy | undefined,
  toolName: string,
  known?: object | null,
): Promise<boolean> {
  const ruled = withCallRuleAllows(policy);
  if (!isHITLEnabled(ruled)) {
    return true;
  }
  if (toolWatchAsks(ruled, toolName) || lateServerAsk(known)(toolName) != null) {
    return false;
  }
  const listed = isChatFreeByName(ruled, toolName) ? allowing(ruled, toolName) : ruled;
  const answer = await createToolPolicyHook(mapToolApprovalPolicy(listed, toolName) ?? {})(
    {
      hook_event_name: 'PreToolUse',
      runId: '',
      toolName,
      toolInput: {},
      toolUseId: '',
    },
    new AbortController().signal,
  );
  return answer.decision === 'allow';
}

/**
 * Assemble tool-approval policy hooks and optional interactive HITL wiring, or
 * `undefined` when the policy is disabled. Non-resumable callers attach only
 * `hooks`; the SDK denies `ask` rather than pausing without a resume surface.
 *
 * The returned `hooks` registry carries the static-config `PreToolUse` policy hook built
 * from {@link mapToolApprovalPolicy} (an enabled policy with no allow/deny/ask lists falls
 * through to `mode: 'default'`, i.e. every tool prompts — the safe default for "HITL on,
 * nothing else specified"), PLUS any host-registered programmatic hooks
 * ({@link registerToolApprovalHook}) resolved against `context`. The static hook is
 * registered first as the baseline; host hooks layer after it. Decisions fold in the SDK
 * as `deny` > `ask` > `allow`, so a host hook can only TIGHTEN the configured policy.
 *
 * `toolHolders` are the run's agents. With them, a call to an MCP-looking name that no agent
 * holds is denied at once with a hint at the held tool it probably meant, instead of pausing the
 * run for an approval that could only end in "Tool not found" (`unknownTool.ts`). Without them
 * the set of callable names is unknown and the hook is not registered.
 *
 * With a `writer` (TENANT-ONLY, docs/develop/head/approvals.md, "Text in your name") every hook reads the arguments as the call will run them, with its texts written,
 * so the rules, the browser gate's question and the card are all about the same bytes.
 *
 * With `edited` (TENANT-ONLY, a resume whose person changed a call on its card) that call's result opens with what was really sent.
 */
export function buildHITLRunWiring(
  policy: TToolApprovalPolicy | undefined,
  context: ToolApprovalHookContext = {},
  mcpToolAliases: readonly MCPToolAlias[] = [],
  resolvedProgrammaticHooks?: readonly ResolvedToolApprovalHook[],
  nativeEditFileAgentIds: ReadonlySet<string> = new Set(),
  toolHolders?: Iterable<ToolHolder>,
  writer?: TextWriter,
  edited?: ReadonlyMap<string, EditedCall>,
): HITLRunWiring | undefined {
  if (!isHITLEnabled(policy)) {
    return undefined;
  }

  const normalizeInput = (input: Parameters<HookCallback<'PreToolUse'>>[0]['toolInput']) => {
    if (typeof input.path !== 'string' || input.path.length === 0) return 'path is required';
    const edits = normalizeEditArgs(input);
    if (typeof edits === 'string') return edits;
    const normalized: typeof input = { ...input, edits };
    delete normalized.old_text;
    delete normalized.new_text;
    delete normalized.replace_all;
    return normalized;
  };
  const withNormalizedEdits =
    (hook: HookCallback<'PreToolUse'>): HookCallback<'PreToolUse'> =>
    async (input, signal) => {
      if (
        input.toolName !== EDIT_FILE_TOOL_NAME ||
        input.executingAgentId == null ||
        !nativeEditFileAgentIds.has(input.executingAgentId)
      ) {
        return hook(input, signal);
      }
      const normalized = normalizeInput(input.toolInput);
      if (typeof normalized === 'string') return { decision: 'deny', reason: normalized };
      /** A fresh updatedInput would supersede the checkpointed proposal on approval replay. */
      Object.assign(input.toolInput, normalized);
      delete input.toolInput.old_text;
      delete input.toolInput.new_text;
      delete input.toolInput.replace_all;
      const result = await hook(input, signal);
      if (result?.updatedInput == null) return result;
      const updatedInput = normalizeInput(result.updatedInput);
      if (typeof updatedInput === 'string') return { decision: 'deny', reason: updatedInput };
      return { ...result, updatedInput };
    };
  const registry = new HookRegistry();
  let activePolicy: TToolApprovalPolicy | undefined = policy;
  const aliases = [...mcpToolAliases];
  const registeredAliases = new Set(
    aliases.map(({ name, aliasName }) => `${name}\u0000${aliasName}`),
  );
  /* TENANT-ONLY: what the run refuses (`registerToolRefusal`): any call, and in place of an `ask` some hook answers. */
  const refusals = buildToolRefusals(context);
  const refusal = async (
    input: Parameters<HookCallback<'PreToolUse'>>[0],
    asking: boolean,
  ): Promise<{ decision: 'deny'; reason: string } | undefined> => {
    for (const refuse of refusals) {
      const reason = await refuse(input, asking);
      if (reason != null) {
        return { decision: 'deny', reason };
      }
    }
    return undefined;
  };
  const refusing = (hook: HookCallback<'PreToolUse'>): HookCallback<'PreToolUse'> =>
    refusals.length === 0
      ? hook
      : async (input, signal) => {
          const answer = await hook(input, signal);
          return answer?.decision === 'ask' ? ((await refusal(input, true)) ?? answer) : answer;
        };
  /** TENANT-ONLY: a matcher of a run that writes waits for the writing, then asks its hook about what will run. */
  const onPreToolUse = (given: HookCallback<'PreToolUse'>) => {
    const hook = refusing(given);
    return registry.register(
      'PreToolUse',
      writer == null
        ? { hooks: [hook] }
        : {
            timeout: WRITER_HOOK_TIMEOUT_MS,
            hooks: [
              async (input, signal) => {
                const toolInput = await writer.write(input);
                return hook(toolInput == null ? input : { ...input, toolInput }, signal);
              },
            ],
          },
    );
  };
  if (writer != null) {
    registry.register('PreToolUse', {
      timeout: WRITER_HOOK_TIMEOUT_MS,
      hooks: [
        async (input) => {
          const updatedInput = await writer.write(input);
          return updatedInput == null ? {} : { updatedInput };
        },
      ],
    });
    registry.register('PostToolUse', {
      hooks: [
        async (input) => {
          /** A draft surface already answers with its text. An edited call keeps this note: its line names the changed fields alone. */
          const note = input.toolName === PRESENT_TOOL_NAME ? null : writer.note(input);
          return note == null ? {} : { additionalContext: note };
        },
      ],
    });
  }
  if (edited != null && edited.size > 0) {
    /** A call that failed says what was tried, or a retry would go out with the voice's own words. */
    registry.register('PostToolUseFailure', {
      hooks: [
        async (input) => {
          const call = edited.get(input.toolUseId);
          return call == null ? {} : { additionalContext: editedNote(call, true) };
        },
      ],
    });
    registry.register('PostToolUse', {
      hooks: [
        async (input) => {
          const call = edited.get(input.toolUseId);
          if (call == null) {
            return {};
          }
          const note = editedNote(call);
          /** A result that is not text (blocks, a picture) keeps its shape, and the note goes beside it. */
          return typeof input.toolOutput === 'string'
            ? { updatedOutput: `${note}\n\n${input.toolOutput}` }
            : { additionalContext: note };
        },
      ],
    });
  }
  /* TENANT-ONLY: a connector added since this run read its rules has none in them. */
  const addedSince = lateServerAsk(context.appConfig?.mcpConfig);
  /* TENANT-ONLY: a refused call is refused whatever the policy allows; a `deny` outranks every other answer. */
  if (refusals.length > 0) {
    onPreToolUse(async (input) => (await refusal(input, false)) ?? {});
  }
  // Static config-driven policy (mode/allow/deny/ask) — the baseline.
  onPreToolUse(
    withNormalizedEdits(async (input, signal) => {
      /* A call the product knows to be harmless is allowed by name, as an `allow` entry would; `deny` and `ask` still win. */
      const listed = isChatFree(activePolicy, input.toolName, input.toolInput)
        ? allowing(activePolicy, input.toolName)
        : activePolicy;
      const answer = await createToolPolicyHook(
        mapToolApprovalPolicy(listed, input.toolName) ?? {},
      )(input, signal);
      const late = addedSince(input.toolName);
      return late && answer.decision !== 'deny' ? late : answer;
    }),
  );

  // A tool the policy lists in `readCalls` is allowed by name above; this hook asks for any call of it that is not one of its reads.
  if ((policy.readCalls?.length ?? 0) > 0) {
    onPreToolUse(createReadCallsHook(() => activePolicy));
  }
  // A tool the policy lists in `askCalls` runs free; this hook asks for the calls its rules name, and for any call it cannot check.
  if ((policy.askCalls?.length ?? 0) > 0) {
    const guardedTools = policy.askCalls?.map((rule) => rule.tool) ?? [];
    onPreToolUse(createAskCallsHook(() => activePolicy, guardedTools));
  }

  // A tool of a watched connector that nobody has looked at asks (`watch.ts`).
  if (policy.watch) {
    onPreToolUse(createToolWatchHook(() => activePolicy));
  }

  const toolCatalog = toolHolders != null ? createRunToolCatalog(toolHolders) : undefined;

  if (toolCatalog != null) {
    onPreToolUse(createUnknownToolHook(toolCatalog));
  }

  // Host-registered programmatic hooks — context-aware, layered after the static-policy hook.
  const programmaticHooks = resolvedProgrammaticHooks ?? buildToolApprovalHooks(context);
  for (const { hook, matcher } of programmaticHooks) {
    if (matcher == null) {
      onPreToolUse(withNormalizedEdits(hook));
      continue;
    }
    let regex: RegExp | null = null;
    try {
      regex = new RegExp(matcher);
    } catch {
      regex = null;
    }
    const compiled = regex;
    onPreToolUse(
      withNormalizedEdits(async (input, signal) => {
        if (compiled == null) {
          return {};
        }
        if (compiled.test(input.toolName)) {
          return hook(input, signal);
        }
        for (const { name, aliasName } of aliases) {
          if (name !== input.toolName) {
            continue;
          }
          if (compiled.test(aliasName)) {
            return hook(input, signal);
          }
        }
        return {};
      }),
    );
  }

  return {
    humanInTheLoop: { enabled: true },
    hooks: registry,
    addResolvedAgent(agent) {
      toolCatalog?.add(agent);
    },
    addMCPToolAliases(newAliasCandidates, updatedPolicy) {
      const newAliases = newAliasCandidates.filter(({ name, aliasName }) => {
        const key = `${name}\u0000${aliasName}`;
        if (registeredAliases.has(key)) {
          return false;
        }
        registeredAliases.add(key);
        return true;
      });
      if (newAliases.length === 0) {
        return;
      }
      aliases.push(...newAliases);
      activePolicy = updatedPolicy;
    },
  };
}
