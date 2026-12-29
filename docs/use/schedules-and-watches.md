# Scheduled chats and watches

Two ways to have Vera do something without asking each time.

## A scheduled chat

An agent runs a prompt at set times and leaves the result in a chat.

1. Press **Scheduled** in the side bar.
2. Press **New schedule**. Give the prompt, the agent and how often.
3. Read the result in **Recent runs**. **Run now** tries it at once.

A run that needs your yes waits for it in its chat.

Deleting an agent of yours turns its scheduled chats off, and the list shows them as **Deleted agent**.

A run does not wait on a service somebody else runs. If one does not answer, the run goes on without it, and its answer says what is missing when the task needed it. The notification always says which one did not answer. If the schedule is about that service (its name or its prompt names it), or no service answers at all, the run waits for a few minutes and then says why it did not run. **Run now** says so at once. A service that refuses its key is an error, and the run says that.

## A watch

A watch reads a web page on a schedule and sends one notification when it changes, holds a phrase or shows a price under your limit. Ask in the chat, for example "Tell me when this price goes under 100" with the address. Ask "What are you watching?" to see them, and ask to pause or delete one.

Watches need notifications on your phone. Your installation may have them switched off.
