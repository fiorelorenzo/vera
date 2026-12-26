// The doctor's `sharepoint` row (`documents.sharepoint`, docs/administer/sign-in.md, "SharePoint files"): the address in the tenant file is a SharePoint of
// the directory people sign in with. SharePoint names its directory to anyone who asks without a token (`WWW-Authenticate: Bearer realm="<id>"`),
// so no permission and no person are needed.
const NEEDS = "the app registration needs the delegated permissions SharePoint AllSites.Read, Microsoft Graph Files.Read.All and User.Read with admin consent, and the exposed scope api://<client id>/access_as_user (only a sign-in proves them)";

/** A network failure or an answer that names no directory skips rather than fails, as the `openid` row does: SharePoint is not this installation's to run. */
export async function checkSharePoint(tenant, fetchFn = fetch) {
  const name = "sharepoint";
  const url = tenant.documents?.sharepoint?.url;
  if (!url) return { name, status: "skipped", reason: "documents.sharepoint is not set" };
  try {
    const res = await fetchFn(`${url}/_vti_bin/client.svc`, { headers: { authorization: "Bearer" }, redirect: "manual" });
    const realm = /\brealm="([^"]+)"/i.exec(res.headers.get("www-authenticate") ?? "")?.[1];
    if (!realm) return { name, status: "skipped", reason: `${url} answered ${res.status} without naming a directory` };
    const directory = tenant.auth.tenantId;
    if (realm.toLowerCase() !== directory.toLowerCase()) {
      return { name, status: "fail", reason: `${url} belongs to the directory ${realm}, not to auth.tenantId ${directory}: the picker would be refused; check documents.sharepoint.url` };
    }
    return { name, status: "pass", reason: `${url} belongs to the directory people sign in with; ${NEEDS}` };
  } catch (err) {
    return { name, status: "skipped", reason: `${url} unreachable (${err.cause?.code ?? err.message}): check the address` };
  }
}
