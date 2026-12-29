// Whether an answer about how Vera works is right in the two ways a machine can tell: it opened the page that answers it,
// and it named that page. Whether what it says is right is read by a person, beside the page.

/** The page of the guide a skill's reference file is (`use/memory`), or null. */
export function pageOf(path) {
  const found = /(?:^|\/)(how-vera-works|administering-vera)\/references\/(?:en|it)-([a-z0-9-]+)\.md$/.exec(String(path));
  return found ? `${found[1] === "how-vera-works" ? "use" : "administer"}/${found[2]}` : null;
}

export function score({ expected, title, opened, answer }) {
  /* Quoted, as the skills ask: a word such as "files" is in any answer about them. */
  const quoted = new RegExp(`["“«]${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[.,]?["”»]`, "i");
  return { opened: opened.includes(expected), named: quoted.test(answer) };
}
