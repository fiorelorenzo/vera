import { Suspense } from 'react';
import { useAtomValue } from 'jotai';
import { lazyWithRecovery } from '~/lib/assets/lazy';
import { guideSheetAtom } from './state';

/* Nothing of the guide is loaded until a page is first opened. */
const GuideSheet = lazyWithRecovery(() => import('./GuideSheet'));

export default function GuideSheetHost() {
  const open = useAtomValue(guideSheetAtom) != null;
  return open ? (
    <Suspense fallback={null}>
      <GuideSheet />
    </Suspense>
  ) : null;
}
