/** TENANT-ONLY. What a redo made of a part of a plan since the person last looked: said in words, not by colour alone. */
import { useLocalize } from '~/hooks';

export default function PlanTag({ mark }: { mark: 'new' | 'changed' }) {
  const localize = useLocalize();
  return (
    <span className="border-border-heavy text-text-primary rounded-md border px-1.5 text-xs font-semibold whitespace-nowrap">
      {localize(mark === 'new' ? 'com_ui_plan_tree_new' : 'com_ui_plan_tree_changed')}
    </span>
  );
}
