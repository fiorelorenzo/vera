import { createStorageAtom } from '~/store/jotai-utils';

/** The column beside the map and the list was hidden on this device. */
export const columnHiddenAtom = createStorageAtom<boolean>('memoryColumnHidden', false);
