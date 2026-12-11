import { useMemo, useState } from 'react';
import { useLocalize } from '~/hooks';
import { addressProblem } from '../connectors/ops';
import type { AddressProblem } from '../connectors/ops';
import { problemText, useTestModel } from '../useTenantSettings';
import { KIND_SPEC, TESTABLE_KINDS, hasKey, needsAddress, needsRegion } from './kinds';
import type { KindOption, ProviderKind } from './kinds';
import { KIND_NAME } from './kindUi';
import { labelProblem, normalizeKey, providerIdFor, readyModels, regionProblem } from './ops';
import type { LabelProblem, ModelDraft, ProviderModel, RegionProblem } from './ops';
import { verdictOf } from './TestResult';
import type { ModelVerdict } from './TestResult';

const EMPTY_ROW: ModelDraft = { id: '', label: '' };

type Provider = Record<string, any>;

/** What the add dialog's key steps read and change: one draft, held only in the dialog. */
export interface KeyDraft {
  label: string;
  setLabel: (next: string) => void;
  url: string;
  setUrl: (next: string) => void;
  region: string;
  setRegion: (next: string) => void;
  key: string;
  setKey: (next: string) => void;
  /** The key as typed, taken out for the request: the field is emptied at once and says so. */
  takeKey: () => string;
  /** A model id to ask one tiny answer of: the test needs one, and lists the models while it is there. */
  tryModel: string;
  setTryModel: (next: string) => void;
  /** The typed rows of models to turn on (a kind that cannot list its models, or a service that did not). */
  rows: ModelDraft[];
  setRows: (next: ModelDraft[]) => void;
  /** The models the last test listed. */
  offered: Array<{ id: string; label?: string }>;
  verdict: ModelVerdict | null;
  /** The key was cleared by a request that has not succeeded. */
  cleared: boolean;
  /** The roles the new models are given to: a role by its index, or `member`. */
  roles: string[];
  setRoles: (next: string[]) => void;
  testing: boolean;
  id: string;
  keyed: boolean;
  keyTyped: boolean;
  models: ProviderModel[];
  labelBad: LabelProblem | null;
  urlBad: AddressProblem | null;
  regionBad: RegionProblem | null;
  detailsOk: boolean;
  testable: boolean;
  choose: (option: KindOption) => void;
  runTest: () => void;
}

/**
 * Everything the person types to add a key (or a service with no key): its name, address or region, the key, the model to try, the
 * models to turn on and the roles to give them to, and what the test said. The key is typed into a password field, held only here and
 * cleared the moment the request is made (or when the dialog closes, which drops the component); it never reaches a summary, a URL, a
 * log or the staged edits, and its stored name is generated and never shown.
 */
export function useKeyDraft({
  kind,
  providers,
  canKeys,
}: {
  /** The kind being added, or null (nothing chosen yet, or a plan: no key). */
  kind: ProviderKind | null;
  providers: readonly Provider[];
  canKeys: boolean;
}): KeyDraft {
  const t = useLocalize();
  const test = useTestModel();
  const [label, setLabelText] = useState('');
  const [labelTouched, setLabelTouched] = useState(false);
  const [url, setUrl] = useState('');
  const [region, setRegion] = useState('');
  const [key, setKeyText] = useState('');
  const [tryModel, setTryModel] = useState('');
  const [rows, setRows] = useState<ModelDraft[]>([EMPTY_ROW]);
  const [offered, setOffered] = useState<Array<{ id: string; label?: string }>>([]);
  const [verdict, setVerdict] = useState<ModelVerdict | null>(null);
  const [cleared, setCleared] = useState(false);
  /** The roles the new models are given to: a role by its index, or `member`. */
  const [roles, setRoles] = useState<string[]>([]);

  const id = useMemo(
    () =>
      kind === null || kind === 'subscription'
        ? ''
        : providerIdFor(
            kind,
            label,
            providers.map((provider) => String(provider.id)),
          ),
    [kind, label, providers],
  );
  const keyed = kind !== null && hasKey(kind);
  const keyTyped = key.trim() !== '';
  const models = readyModels(rows);
  const labelBad = labelProblem(label);
  const urlBad = kind !== null && needsAddress(kind) ? addressProblem(url) : null;
  const regionBad = kind !== null && needsRegion(kind) ? regionProblem(region) : null;
  const detailsOk =
    kind !== null &&
    labelBad === null &&
    id !== '' &&
    urlBad === null &&
    regionBad === null &&
    (!keyed || (canKeys && keyTyped));
  const testable = kind !== null && TESTABLE_KINDS.includes(kind);

  const touched = () => setVerdict(null);

  /** A card was chosen: a built-in kind has a name of its own to start from; a custom service is named by the person. */
  const choose = (option: KindOption) => {
    setVerdict(null);
    setOffered([]);
    if (option.service) return;
    if (!labelTouched) {
      setLabelText(KIND_SPEC[option.kind].endpoint === null ? '' : t(KIND_NAME[option.kind]));
    }
    if (!hasKey(option.kind)) setKeyText('');
  };

  const runTest = () => {
    if (kind === null) return;
    setVerdict(null);
    test.mutate(
      {
        kind,
        ...(needsAddress(kind) ? { baseURL: url.trim() } : {}),
        model: tryModel.trim(),
        ...(keyed && keyTyped ? { key: normalizeKey(kind, key) } : {}),
      },
      {
        onSuccess: (result) => {
          setVerdict(verdictOf(result));
          setOffered(result.models ?? []);
        },
        onError: (error) => setVerdict({ ok: false, reason: problemText(error) || undefined }),
      },
    );
  };

  return {
    label,
    setLabel: (next: string) => {
      setLabelText(next);
      setLabelTouched(true);
      touched();
    },
    url,
    setUrl: (next: string) => {
      setUrl(next);
      touched();
    },
    region,
    setRegion: (next: string) => {
      setRegion(next);
      touched();
    },
    key,
    setKey: (next: string) => {
      setKeyText(next);
      setCleared(false);
      touched();
    },
    /** The key as typed, taken out for the request: the field is emptied at once and says so. */
    takeKey: () => {
      const sent = key;
      setKeyText('');
      setCleared(keyed);
      return sent;
    },
    tryModel,
    setTryModel: (next: string) => {
      setTryModel(next);
      touched();
    },
    rows,
    setRows,
    offered,
    verdict,
    cleared,
    roles,
    setRoles,
    testing: test.isLoading,
    id,
    keyed,
    keyTyped,
    models,
    labelBad,
    urlBad,
    regionBad,
    detailsOk,
    testable,
    choose,
    runTest,
  };
}
