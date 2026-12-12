// LOR-975: what a change from the head may do to the `secrets:` section of `tenant.yaml`. Pure: no I/O. `changes.mjs` asks it for every change
// that is not the operator's, next to the rules for `credentials:`.
//
// A secret names a value, it never carries one, and what it points at is fixed when it is made: a sealed file `secrets/<name>.secret` of its own, or
// an existing credential that is neither the installation's (`managedRefs`) nor the key of a person's own connector. Re-pointing an entry that exists
// is how a value that was never granted would be read, so it is the operator's.
//
// A credential may be named only when the head may itself write it (`editableRefs`: the keys of connectors and of model providers, and a new `CONN_` key), is a
// file of the tenant's own credentials folder (never a `{ path }` into another folder or tenant, which the head never opens), and is neither the installation's
// nor the key of a person's own connector: the head variables, sign-in secrets and orphans stay the operator's, whoever holds `secrets.write`.

/** The sealed file a secret made from the head keeps its value in, under the tenant's credentials folder. */
export const secretFileOf = (name) => `secrets/${name}.secret`;

/**
 * Why `ref` may not back a secret, or null. `credentials` is the tenant's `credentials` map, `managed` the installation's own refs, `editable` the refs the head may write,
 * `personal` the keys of people's own connectors and `newRef` the pattern of a credential the head makes.
 * @param {string} ref
 * @param {{ credentials: object, managed: Set<string>, editable: Set<string>, personal: Set<string>, newRef: RegExp }} rules
 */
export function credentialWithheld(ref, { credentials, managed, editable, personal, newRef }) {
  if (managed.has(ref)) return `the credential ${ref} belongs to the installation and is not given to a machine`;
  if (personal.has(ref)) return `the credential ${ref} is the key of a person's own connector and is not given to a machine from here`;
  if (typeof credentials?.[ref] !== "string") return `the credential ${ref} is a file the installation keeps in another folder, which is not given to a machine`;
  if (!editable.has(ref) && !newRef.test(ref)) return `the credential ${ref} is not the key of a connector or a model provider, so it is the operator's and is not given to a machine`;
  return null;
}

/**
 * @param {object} before the parsed configuration before the change
 * @param {object} after the parsed configuration after it
 * @param {Parameters<typeof credentialWithheld>[1]} rules what `credentialWithheld` needs, read from the configuration after the change
 * @returns {Array<{ path: string, message: string }>}
 */
export function secretProblems(before, after, rules) {
  const problems = [];
  const names = new Set([...Object.keys(before?.secrets ?? {}), ...Object.keys(after?.secrets ?? {})]);
  for (const name of names) {
    const was = before?.secrets?.[name];
    const now = after?.secrets?.[name];
    if (now === undefined || JSON.stringify(was) === JSON.stringify(now)) continue;
    const at = `secrets.${name}`;
    if (was !== undefined) {
      if (was.file !== now.file || was.credential !== now.credential) problems.push({ path: at, message: `what the secret ${name} points at is not changed from the head: set its value instead, or make a new name` });
      continue;
    }
    if (now.file !== undefined && now.file !== secretFileOf(name)) problems.push({ path: `${at}.file`, message: `a secret made from the head keeps its value in ${secretFileOf(name)}, not ${String(now.file).slice(0, 80)}` });
    if (now.credential !== undefined) {
      const why = credentialWithheld(now.credential, rules);
      if (why !== null) problems.push({ path: `${at}.credential`, message: why });
    }
  }
  return problems;
}
