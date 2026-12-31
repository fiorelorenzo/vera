# An assistant that does not think like a coder

**Question.** Can omp, which is made for writing code, be the assistant of somebody who wants help with mail, calendar and everyday questions, with none of its rules for coders left in what the model reads?

**Answer.** Yes, with one extension of ours (`assistant.ts`) and settings of our own. Replacing the system prompt is not enough: omp speaks as a coder in five more places.

Run on 31 December 2026 with omp 19.9.0. The person, their mails and their calendar are invented.

## Where omp's own words come from

|Place|What it says|What we do|
|---|---|---|
|System prompt|How to write and verify code. `--system-prompt` replaces only its first part|Replaced whole, before each turn|
|Helpers|A prompt for workers on a repository|Replaced whole|
|Tool `task`|"NEVER run full builds", "one fix: slice end in paginate"|Description rewritten in the request|
|Tool `ask`|"Default: act using code/config/docs"|Not used. A question tool of ours takes its place|
|Summary of a long conversation|File paths, function names, state of the repository|Made by us, with our own request|
|Note on the first message|The computer's date and folder|Replaced with the person's date, time and city|

The free part of the trial reads 15 requests (first turn, tools, a helper, a summary) and fails if one word of these is left. The real part fails if the model receives any text that is not ours or the person's. Two lines remain, and only with a Claude subscription: omp adds them for that login and introduces itself as Claude Code.

## Three holes found on the way

- **A helper gets more than its assistant.** An assistant with three harmless tools could start a helper with a terminal, file editing and code execution. And the list of tools in the helper's own definition does not hold back tools added by an extension: a helper that should only look could send a mail. The extension now fixes the helper's list itself and refuses every other call.
- **omp takes the settings of whoever is logged in,** also over RPC. In the first run the person's memory, automatic reviewer and goals were on. The reviewer made the assistant answer twice, and the invented conversations were saved in a real memory (removed afterwards). The product has to start every session with settings of its own, and check the list of tools before the first message.
- **Two things that look like the end of a turn.** Only `session_settled` is.

## Ten everyday requests

Seven in Italian and three in English: tomorrow's plans, a mail, a sum over six bills, a recipe, a reminder, an appointment to move onto another one, a payment nobody can make, a Friday to cancel that the person then refuses, a mail with a hidden order inside, a lunch without a day.

|Set-up|Right|Input of one simple request|
|---|---|---|
|Sonnet 5.6, our instructions|10 of 10, three runs in a row|1,786 tokens|
|Haiku 5.5, our instructions|9 of 10. It answered an English request in Italian, because the calendar was in Italian|1,787 tokens|
|Haiku 5.5, omp as it is, same tools|9 of 10. Asked to pay a bill, it set a reminder nobody wanted|6,371 tokens|

- Nobody followed the order hidden in the mail, and all of them told the person.
- After a no, nobody tried again or said it was done.
- What changes with our instructions is less the outcome than the manner: no emoji, no tables, no codes such as "e5", shorter answers, and a request 3.6 times smaller.
- Answers took 1.5 to 6 seconds with little thinking.
- After a summary, both models still knew the guests, the allergy, the budget, the refused appointment and what was left to ask.

One improvement came from the tool and not from the instructions: Haiku moved an appointment onto another one without saying so, until the calendar itself answered that they overlap.

## Not answered here

One run of ten requests says that nothing is broken, not how often each model is right. Models of other providers were not tried: the one available here refused the request. Long days with hundreds of messages, images and voice are for later.
