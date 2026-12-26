// Where a name is defined, told from the line that holds it: a few patterns for each language, over the lines `git grep` found. No parser
// and no index, so it misses what is not written as one of these on one line: a re-export or a destructuring that renames, a computed or
// generated name, a signature whose name and opening brace are on different lines in a language with no keyword for functions.

/** `[extensions, patterns]`: `NAME` stands for the name looked for. */
const LANGUAGES = [
  [
    "js jsx mjs cjs ts tsx mts cts vue svelte",
    [
      /\b(function|class|interface|type|enum|namespace)(\s*\*\s*|\s+)NAME(?![\w$])/,
      /\b(const|let|var)\s+NAME(?![\w$])/,
      // A method of a class or of an object literal. With a modifier in front it can be nothing else; without one it has to close its
      // parameters and open its body on the line, which tells it from a call.
      /^\s*((public|private|protected|static|override|readonly|async|get|set)\s+)+\*?\s*#?NAME\s*(<[^()]*>)?\(/,
      /^\s*\*?\s*#?NAME\s*(<[^()]*>)?\((?!.*(\)\s*\.|\bfunction\b|=>))[^;]*\)\s*(:[^=;]+)?\{\s*(\}\s*,?\s*)?$/,
      // A function given to a property or a variable.
      /(^|[\s{,.])NAME\s*[:=]\s*(async\s+)?(function\b|(<[^()]*>)?\([^()]*\)\s*(:[^=]+)?=>|[\w$]+\s*=>|\(\s*$)/,
      /\bexports\.NAME\s*=(?!=)/,
    ],
  ],
  ["py pyi", [/^\s*(async\s+)?(def|class)\s+NAME\b/, /^NAME\s*(:[^=]+)?=(?!=)/]],
  ["go", [/^func\s*(\([^)]*\)\s*)?NAME\b/, /^\s*(type|var|const)\s+NAME\b/, /^\s+NAME\s+(struct|interface)\b/]],
  ["rs", [/\b(fn|struct|enum|trait|type|mod|const|static|union)\s+NAME\b/, /macro_rules!\s*NAME\b/]],
  ["rb rake", [/^\s*(def\s+(self\.)?|class\s+|module\s+)NAME(?![\w?!])/]],
  ["php", [/\b(function|class|interface|trait|enum|const)\s+&?NAME\b/]],
  [
    "java kt kts scala swift cs dart groovy",
    [
      /\b(class|interface|enum|record|struct|object|trait|protocol|typealias|fun|func|def|val|var)\s+(<[^>]*>\s*)?([\w.]+\.)?NAME\b/,
      /^\s*(?!(return|new|else|throw|await)\b)([\w<>[\],.?@]+\s+)+NAME\s*\([^;=]*(\)\s*(throws [\w., ]+)?\{?|,)?\s*$/,
    ],
  ],
  [
    "c h cc cpp cxx hpp hh m mm",
    [/\b(struct|class|enum|union|namespace)\s+NAME\b(?!\s*[\w*;),=])/, /^\s*#\s*define\s+NAME\b/, /^(?!\s)[\w\s*:<>,&]*[\s*&:]NAME\s*\([^;]*$/, /^\s*typedef\b.*\bNAME\s*;/],
  ],
  ["sh bash zsh", [/^\s*(function\s+)?NAME\s*\(\s*\)/, /^\s*function\s+NAME\b/]],
  ["sql", [/create\s+(or\s+replace\s+)?((unique|temporary|materialized)\s+)?(table|view|function|procedure|type|index|trigger)\s+(if\s+not\s+exists\s+)?(["`]?\w+["`]?\.)?["`]?NAME\b/i]],
];
/** A file of a language not listed: the keywords most of them share. */
const ANY = [/\b(function|class|interface|type|def|fn|func|struct|enum|trait|module)\s+NAME\b/];

const BY_EXTENSION = new Map(LANGUAGES.flatMap(([extensions, patterns]) => extensions.split(" ").map((extension) => [extension, patterns])));

/** `(path, line) => whether that line of that file defines `name``. */
export function definitionTest(name) {
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const built = new Map();
  return (path, line) => {
    const patterns = BY_EXTENSION.get(path.slice(path.lastIndexOf(".") + 1).toLowerCase()) ?? ANY;
    let compiled = built.get(patterns);
    if (!compiled) built.set(patterns, (compiled = patterns.map((each) => new RegExp(each.source.replaceAll("NAME", () => literal), each.flags))));
    return compiled.some((pattern) => pattern.test(line));
  };
}
