# Brief: the page a dead public artifact link lands on (LOR-879)

Asked for by the owner on 2026-11-18 ("una pagina di cortesia più bella quando si va al link di un artefatto pubblico e non lo si
trova, sia da loggato che non"). Every choice below is answered by the taste profile (axis 7, guided error states; axis 3, flat and
drawn; axis 1, airy), so no option sheet was needed. Lines marked *inferred* were filled from the repo.

```
Subject      `/artifact-unavailable`, a public page of the head, where a person who opened a public artifact link that no longer
             works lands: turned off, deleted, expired, or a wrong address.
Audience     mostly someone outside the installation (a client the owner sent a link to), signed out, often on a phone; sometimes
             a person of the installation, signed in.
The job      Say the link no longer works and what to do about it, without saying why or whether the artifact exists.
Palette      No new value: `presentation` ground, `text-primary`, `text-secondary`, the head's outline button. (inferred)
Type         Title `text-2xl` semibold, body `text-sm` secondary, as the head's own pages. (inferred)
Density      Airy: one centred column, at most 28rem wide, vertically centred.
Signature    The tenant's own mark above the sentence, so a visitor from outside knows whose page this is.
States       Signed out (the sentence, a quiet "Have an account? Sign in"), signed in (the sentence, one line more, and "Go to your
             artifacts"), session not known yet (the sentence only); light and dark; 390px and desktop.
Constraints  Every string has its `en` and `it` key. The same words for every reason. No illustration, icon badge or apology
             (axis 7); no shadow, nothing round larger than the 8px radius (axis 3).
Non-goals    The bare 404 that frames, scripts and files keep; the public view itself.
```

The decision is the 2026-11-18 row in `DECISIONS.md`.
