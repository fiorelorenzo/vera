// Whether an installation serves its coding agents from the subscription pool (LOR-811): the agents are on (`features.dispatch`, in containers of their own), the subscription proxy
// is on, and the Settings service is, since it is the one place that says which accounts a person may spend (`GET /v1/accounts/route`). Then omp spends the
// accounts (Claude and ChatGPT plans) their person holds, through the relay the dispatch service serves on the agents' bridge (`src/services/dispatch/agent-relay.mjs`).
// One function, because the service table (which credentials dispatch is given), the dispatch service (whether it serves the relay) and the doctor all ask the same question.

/** @param {import("./tenant.mjs").Tenant} tenant */
export const servesAgentsFromPool = (tenant) => tenant?.features?.dispatch === true && tenant.features?.subscriptionProxy === true && tenant.features?.settings === true;
