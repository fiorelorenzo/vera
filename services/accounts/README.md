# The account service

Signs people in to the providers of omp, renews their sign-ins and passes their model calls on, on omp's own `pi-ai`.
It keeps nothing: the server seals what a sign-in gives.

## One way to sign in to each provider

The person never chooses how. Where omp has several ways to one account, or a sign-in asks which to take, the choice is
made here (`CHOSEN` and `SETTLED` in `src/providers.ts`): the one that asks the least of the person and lasts. A test
fails when omp gains a second way that nobody has chosen between.

A subscription and a key of one company are two providers in omp (ChatGPT and OpenAI, SuperGrok and the xAI API), and
both are offered.

| Provider               | What omp has                                                      | Ours                                                                                                              | Why                                                                                                                                                    |
| ---------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Claude                 | On its page; the same for a token that lasts a year               | On its page                                                                                                       | The same page and press, and it renews by itself. The year's token stops after a year                                                                  |
| ChatGPT                | On its page; a code                                               | On its page; a code where this device cannot hear the browser                                                     | The code works only for who switched it on in ChatGPT's security settings, and most have not                                                           |
| Z.AI (GLM Coding Plan) | A key; on its page                                                | A key                                                                                                             | Its page sends the browser to a `zcode://` address that only Z.ai's program opens, and the person would copy it by hand. The key is copied from a page |
| Devin                  | On its page; the file of Devin's own program; Windsurf Enterprise | On its page, which takes Google, GitHub, a mail or a company's sign-in. Windsurf Enterprise under "Can't get in?" | A Windsurf seat cannot finish Devin's page. A server has no file of that program                                                                       |
| Kiro                   | Google, GitHub, AWS Builder ID, a company's AWS, a key            | Google. The others are said before the browser opens                                                              | Kiro's page takes only the kind of account the sign-in was started for, so it cannot be left to the page                                               |
| GitHub Copilot         | github.com or a company's own GitHub                              | github.com                                                                                                        | A company's own address is refused by this service                                                                                                     |

## Accounts of another kind

Nobody is shut out by the choice. Where the provider's own page lets a person choose how to enter, they are sent there.
Where its accounts are really of several kinds (`OTHERS` in `src/providers.ts`), the sign-in offers the others under
"Can't get in?", and only there; where the provider's page takes only the kind it was opened for (Kiro), the app shows
them before it opens the browser. Signing in again to such an account takes its kind.

A region that omp asks for by number (Alibaba's plans, Otari) is shown by name, the one of where the device is first.

An account connected in a way that is no longer here goes on working: it is renewed by its provider, not by its way.

A way that cannot work where the person is gives way to the next without asking: only ChatGPT has a next one. Every other
provider that sends the browser back to the person's device leaves the address to paste where nothing hears it.

## Tests

`pnpm test:services` runs the service against stand-ins for every provider: nothing leaves the machine.
