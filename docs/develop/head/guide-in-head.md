# The guide inside the head

The pages of `docs/use` and `docs/administer` are read inside the head, in the reader's language, with their pictures. They are written once, in `docs/`. The services image keeps the two folders, and the head's image takes them from it (`stageGuide` in `deploy/overlay/stage.mjs`, to `/app/guide`), so the pages are those of the running version. `TENANT_GUIDE_DIR` points elsewhere for a spec or a run from a checkout.

## The head's route

`api/server/routes/tenantGuide.js`, mounted at `/api/tenant/guide`:

| Call | Answers | Who |
| --- | --- | --- |
| `GET /?lang=` | every page, in the order its folder's index links them; `lang` starting with `it` is Italian, anything else English | a signed-in person; the pages of `administer` only with `settings.read` |
| `GET /img/:file` | a picture | anyone: an `<img>` carries no session, and the pictures are the public docs' |

A technical reference (first line `<!-- reference: English only -->`) is no page. 404 when the image carries no guide.

## Where a page opens

- The account menu's **Guide** opens `/guide/:door/:page`: the list with the search at the left and the page beside it, on a phone one after the other.
- A "?" opens one page over where the person is (`components/Guide/GuideSheet.tsx`): a sheet on a phone, a panel from 768px. The address does not change, so nothing typed is lost; a copy of the history entry is pushed, so back closes it, like Escape and the close button, and the focus returns to what opened it.

## Under an answer

The skills `how-vera-works` and `administering-vera` have the model read a reference file of the page. `components/Guide/sources.ts` takes the pages from those `read_file` calls of a finished answer, and `GuideSources.tsx` draws a row for each one the person may read; a shared chat read without signing in draws none. The row opens the page in the right panel beside the chat (`RightPanelHost`, panel `guide`), and on a phone in the guide's sheet over the whole screen, which back closes. Whether real models open and name the right page is asked by [the guide's questions](../evals-guide.md).

Every "?" is named in `components/Guide/places.ts` and nowhere else. The documentation check (`deploy/ci/docs-check.mjs`) fails on a page named there that does not exist. A new page, area or card gets its "?" by adding a line there and drawing `<GuideHelp place="..." />`; a Settings area gets it from its id alone.

Nothing of the guide is loaded until it is first opened: the components are their own chunks, and the pages are one request, which the search then reads in the browser.
