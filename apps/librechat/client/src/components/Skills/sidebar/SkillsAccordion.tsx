import SkillsSidePanel from './SkillsSidePanel';

/** Product patch (LOR-695): no admin-settings footer. The tenant file and Settings are the one source of role permissions. */
export default function SkillsAccordion() {
  return (
    <div className="flex h-full w-full flex-col overflow-hidden">
      <SkillsSidePanel className="min-h-0 flex-1 border-e-0" />
    </div>
  );
}
