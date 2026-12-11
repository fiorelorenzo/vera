import { createElement } from 'react';
import type { ComponentType } from 'react';
import { ClaudeIcon } from '@librechat/client';
import { Cloud, CloudCog, Gem, Router, Server, UserRoundCheck, Zap } from 'lucide-react';
import type { TranslationKeys } from '~/hooks';
import { isService } from './kinds';
import type { ProviderKind, Service } from './kinds';

type KindIcon = ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>;

/** Claude's own spark (LOR-827), where the kind is Anthropic's API: the endpoint serves Claude. */
const ClaudeKindIcon: KindIcon = ({ className }) => createElement(ClaudeIcon, { className });

/** What a person sees for each kind: its icon, its name and one line of what it is. Colour is never the only thing that tells them apart. */
export const KIND_ICON: Record<ProviderKind, KindIcon> = {
  anthropic: ClaudeKindIcon,
  openai: Zap,
  google: Gem,
  bedrock: Cloud,
  vertex: CloudCog,
  'openai-compatible': Server,
  subscription: UserRoundCheck,
  'omp-gateway': Router,
};

export const KIND_NAME: Record<ProviderKind, TranslationKeys> = {
  anthropic: 'com_tenant_settings_models_kind_anthropic',
  openai: 'com_tenant_settings_models_kind_openai',
  google: 'com_tenant_settings_models_kind_google',
  bedrock: 'com_tenant_settings_models_kind_bedrock',
  vertex: 'com_tenant_settings_models_kind_vertex',
  'openai-compatible': 'com_tenant_settings_models_kind_openai_compatible',
  subscription: 'com_tenant_settings_models_kind_subscription',
  'omp-gateway': 'com_tenant_settings_models_kind_omp_gateway',
};

export const KIND_HELP: Record<ProviderKind, TranslationKeys> = {
  anthropic: 'com_tenant_settings_models_kind_anthropic_help',
  openai: 'com_tenant_settings_models_kind_openai_help',
  google: 'com_tenant_settings_models_kind_google_help',
  bedrock: 'com_tenant_settings_models_kind_bedrock_help',
  vertex: 'com_tenant_settings_models_kind_vertex_help',
  'openai-compatible': 'com_tenant_settings_models_kind_openai_compatible_help',
  subscription: 'com_tenant_settings_models_kind_subscription_help',
  'omp-gateway': 'com_tenant_settings_models_kind_omp_gateway_help',
};

/** A subscription's two plans, named as a person knows them: "Claude plan", "ChatGPT plan". */
export const SERVICE_NAME: Record<Service, TranslationKeys> = {
  claude: 'com_tenant_settings_models_service_claude',
  codex: 'com_tenant_settings_models_service_codex',
};

export const SERVICE_HELP: Record<Service, TranslationKeys> = {
  claude: 'com_tenant_settings_models_service_claude_help',
  codex: 'com_tenant_settings_models_service_codex_help',
};

/** The name a provider's kind is shown under: a plan is named by its service ("Claude plan"), every other kind by its own name. */
export const providerKindName = (kind: ProviderKind, service?: unknown): TranslationKeys =>
  kind === 'subscription' && isService(service) ? SERVICE_NAME[service] : KIND_NAME[kind];
