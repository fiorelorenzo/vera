import AutoSendPrompt from '../buttons/AutoSendPrompt';
import PromptSidePanel from './GroupSidePanel';
import FilterPrompts from './FilterPrompts';

/** Product patch (LOR-695): no admin-settings footer. The tenant file and Settings are the one source of role permissions. */
export default function PromptsAccordion() {
  return (
    <PromptSidePanel className="space-y-2 pt-2">
      <FilterPrompts>
        <AutoSendPrompt />
      </FilterPrompts>
    </PromptSidePanel>
  );
}
