/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("The voices' faces").
 *
 * The faces of a Settings Save the head has not answered yet. Every surface draws them at once, whatever it reads from the head
 * meanwhile, and a refusal takes them away.
 */
import { atom } from 'jotai';
import type { TFaceConfig, TFaceLook } from 'librechat-data-provider';
import type { Path } from '~/components/TenantSettings/types';
import { ROOT_LOOK } from './look';

export type PendingFace = {
  /** The Save's changes to faces, at their places in the tenant file. */
  edits: Array<{ path: Path; value: unknown }>;
  style?: string;
  /** The installation's look of each voice whose avatar changes, by voice id; `undefined` for one left with its mark. */
  looks: Record<string, TFaceLook | undefined>;
  /** The id in `looks` of the first agent, when its avatar changes. */
  first?: string;
};

export const pendingFacesAtom = atom<readonly PendingFace[]>([]);

/** `face` as it will be once `pending` is saved: the first agent keeps the parts this person chose over the installation's. */
export function withPendingFace(face: TFaceConfig, pending: PendingFace): TFaceConfig {
  const looks = { ...face.looks };
  for (const [id, look] of Object.entries(pending.looks)) {
    looks[id] = id === pending.first ? { ...(look ?? ROOT_LOOK), ...face.own } : look;
  }
  return { ...face, looks, ...(pending.style !== undefined && { style: pending.style }) };
}
