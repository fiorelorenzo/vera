# Contributing

Thank you for looking. Vera is young and changes fast, so for anything larger than a fix, open an issue before you write the code.

## Ask and report

Questions, bugs and ideas go in [GitHub issues](https://github.com/letsrebase/vera/issues). Vulnerabilities never do: report them privately, as [SECURITY](SECURITY.md) says.

## Build and test

[Development](docs/development.md) has what to install, how to build, how to run a server on your machine and where things are.

```sh
pnpm check   # formatting, lint, types, clippy
pnpm test    # the web, account service and Rust tests; needs Docker and Chrome
```

## A pull request

- It starts from `main`. The `legacy` branch is the first Vera and takes urgent fixes only.
- One change, with a title like `fix(runner): what is true now` and a body that says why.
- `ci` is green. It is the one required check.
- A test for what a person or another part would notice.
- What a person sees, what the product does or how it is made changes [the experience](docs/experience.md) or [the architecture](docs/architecture.md) in the same pull request, and the README where a reader meets it. A change to a decided behaviour is agreed with the owner, in an issue, before you build it.
- Text is in English. The app's own words are in English and Italian, and a pull request that adds one adds both. If you cannot write the Italian, say so and we will.
- This repository is public: invented names and `example.com` in code, tests and pictures, never a real person's data or a key.

[AGENTS.md](AGENTS.md) has the rules of the code, for people and for coding agents alike.

## Licence

Contributions are licensed under [AGPL-3.0](LICENSE), like the project.
