import React, { useMemo } from 'react';
import { TooltipAnchor } from '@librechat/client';
import { getConfigDefaults } from 'librechat-data-provider';
import type { TStartupConfig } from 'librechat-data-provider';
import type { ModelSelectorProps } from '~/common';
import {
  renderModelSpecs,
  renderEndpoints,
  renderSearchResults,
  renderCustomGroups,
} from './components';
import { ModelSelectorProvider, useModelSelectorContext } from './ModelSelectorContext';
import { useShortcutAriaKey, useShortcutHint } from '~/hooks/useKeyboardShortcuts';
import { ModelSelectorChatProvider } from './ModelSelectorChatContext';
import { getSelectedIcon, getDisplayValue } from './utils';
import { activateCatalog } from '~/hooks/useCatalogWarmup';
import { CustomMenu as Menu } from './CustomMenu';
import { isModelSelectorShown } from './shown';
import { pickerOffSpecs } from '~/utils/ownAgents';
import DialogManager from './DialogManager';
import { useLocalize } from '~/hooks';

const defaultInterface = getConfigDefaults().interface;

function activateSelectorCatalogs(open: boolean) {
  if (!open) return;
  activateCatalog('models');
  activateCatalog('agents');
  activateCatalog('assistants');
}

function ModelSelectorContent({ disabled }: Pick<ModelSelectorProps, 'disabled'>) {
  const localize = useLocalize();
  const modelSelectorHint = useShortcutHint('openModelSelector', localize('com_ui_select_model'));
  const modelSelectorAriaKey = useShortcutAriaKey('openModelSelector');

  const {
    // LibreChat
    agentsMap,
    modelSpecs,
    mappedEndpoints,
    endpointsConfig,
    // State
    searchValue,
    searchResults,
    selectedValues,
    // Functions
    setSearchValue,
    setSelectedValues,
    // Dialog
    keyDialogOpen,
    onOpenChange,
    keyDialogEndpoint,
  } = useModelSelectorContext();

  const selectedIcon = useMemo(
    () =>
      getSelectedIcon({
        mappedEndpoints: mappedEndpoints ?? [],
        selectedValues,
        modelSpecs,
        endpointsConfig,
        agentsMap,
      }),
    [mappedEndpoints, selectedValues, modelSpecs, endpointsConfig, agentsMap],
  );
  const selectedDisplayValue = useMemo(
    () =>
      getDisplayValue({
        localize,
        agentsMap,
        modelSpecs,
        selectedValues,
        mappedEndpoints,
      }),
    [localize, agentsMap, modelSpecs, selectedValues, mappedEndpoints],
  );

  const trigger = (
    <TooltipAnchor
      aria-label={localize('com_ui_select_model')}
      description={modelSelectorHint}
      render={
        <button
          data-testid="model-selector-button"
          aria-keyshortcuts={modelSelectorAriaKey}
          className="border-border-light bg-presentation text-text-primary hover:bg-surface-active-alt rounded-theme-control flex h-9 max-w-full items-center gap-2 border px-3 py-2 text-sm"
          aria-label={localize('com_ui_select_model')}
        >
          {selectedIcon && React.isValidElement(selectedIcon) && (
            <div className="flex shrink-0 items-center justify-center overflow-hidden">
              {selectedIcon}
            </div>
          )}
          <span className="truncate text-start">{selectedDisplayValue}</span>
        </button>
      }
    />
  );

  return (
    <div className="relative flex max-w-[60vw] min-w-0 flex-col items-center gap-2 sm:max-w-xs">
      <Menu
        disabled={disabled}
        onOpenChange={activateSelectorCatalogs}
        values={selectedValues}
        onValuesChange={(values: Record<string, any>) => {
          setSelectedValues({
            endpoint: values.endpoint || '',
            model: values.model || '',
            modelSpec: values.modelSpec || '',
          });
        }}
        onSearch={(value) => setSearchValue(value)}
        combobox={<input id="model-search" placeholder=" " />}
        comboboxLabel={localize(
          modelSpecs?.length ? 'com_endpoint_search_voices' : 'com_endpoint_search_models',
        )}
        trigger={trigger}
      >
        {searchResults ? (
          renderSearchResults(searchResults, localize, searchValue)
        ) : (
          <>
            {/* Render ungrouped modelSpecs (no group field) */}
            {renderModelSpecs(
              modelSpecs?.filter((spec) => !spec.group) || [],
              selectedValues.modelSpec || '',
            )}
            {/* Render endpoints (will include grouped specs matching endpoint names) */}
            {renderEndpoints(mappedEndpoints ?? [])}
            {/* Render custom groups (specs with group field not matching any endpoint) */}
            {renderCustomGroups(modelSpecs || [], mappedEndpoints ?? [])}
          </>
        )}
      </Menu>
      <DialogManager
        keyDialogOpen={keyDialogOpen}
        onOpenChange={onOpenChange}
        endpointsConfig={endpointsConfig || {}}
        keyDialogEndpoint={keyDialogEndpoint || undefined}
      />
    </div>
  );
}

export default function ModelSelector({ startupConfig, disabled }: ModelSelectorProps) {
  /* TENANT-ONLY: the role's picker switch governs the installation's voices; a person's own agents are always offered
     beside the voice a new chat starts on (`modelSpecs`' default). */
  const off = startupConfig?.voicePicker === false;
  const config = useMemo(() => {
    if (!off || !startupConfig?.modelSpecs) {
      return startupConfig;
    }
    const list = pickerOffSpecs(startupConfig.modelSpecs.list);
    return {
      ...startupConfig,
      modelSpecs: { ...startupConfig.modelSpecs, list, addedEndpoints: [] },
      interface: {
        ...(startupConfig.interface ?? defaultInterface),
        modelSelect: false,
      } as TStartupConfig['interface'],
    };
  }, [off, startupConfig]);

  if (!isModelSelectorShown(config)) {
    return null;
  }

  // TENANT-ONLY: the person's role has the voice picker off, so every new chat starts on their start voice and, with no agent
  // of their own, there is nothing to pick. The list stays in the config for the conversations already on another voice.
  // Absent (a head that predates the switch): shown, as before.
  if (off && !config?.modelSpecs?.list.length) {
    return null;
  }

  // TENANT-ONLY: where people make agents, the choice appears once there is more than one to choose from.
  if (
    config?.ownAgents &&
    config.interface?.modelSelect === false &&
    (config.modelSpecs?.list.filter((spec) => spec.showInMenu !== false).length ?? 0) < 2
  ) {
    return null;
  }

  return (
    <ModelSelectorChatProvider>
      <ModelSelectorProvider startupConfig={config}>
        <ModelSelectorContent disabled={disabled} />
      </ModelSelectorProvider>
    </ModelSelectorChatProvider>
  );
}
