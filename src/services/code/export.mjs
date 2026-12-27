// What Vera Code holds of a person, in their export (`../../erasure`): the cards they delegated (the owner's too when they are the owner: a card with no
// person is theirs), what was proposed or found for them and their preferences. No claim, key or machine of a runner.
const lower = (text) => String(text ?? "").toLowerCase();
const CARD = ["installation", "id", "identifier", "title", "url", "state", "createdAt"];
const picked = (record) => Object.fromEntries(CARD.filter((key) => record[key] !== undefined).map((key) => [key, record[key]]));

/** @param {{ store: { state: object } }} deps */
export const codeExporters = ({ store }) => ({
  async "delegated-work"({ addresses, isOwner }, out) {
    const mine = new Set(addresses.map(lower));
    const theirs = (record) => (record?.person ? mine.has(lower(record.person)) : isOwner);
    const { cards = {}, filed = [], findings = {}, plans = {}, prefs = {} } = store.state;
    const work = {
      cards: Object.values(cards).filter(theirs).map(picked),
      filed: filed.filter(theirs).map(picked),
      findings: Object.values(findings).filter(theirs).map(picked),
      plans: Object.values(plans).filter(theirs).map(picked),
      preferences: Object.fromEntries([...mine].filter((address) => Object.hasOwn(prefs, address)).map((address) => [address, { digest: prefs[address].digest === true }])),
    };
    if (work.cards.length + work.filed.length + work.findings.length + work.plans.length + Object.keys(work.preferences).length > 0) await out.json("delegated work/cards.json", work);
  },
});
