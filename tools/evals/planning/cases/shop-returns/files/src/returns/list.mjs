// The returns of an invented shop, as the returns page lists them.
export function listReturns(store, { month } = {}) {
  return store.returns.filter((each) => !month || each.date.startsWith(month));
}
