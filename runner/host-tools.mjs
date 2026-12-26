// The tools a run has that the runner executes (`rpc.mjs`, `setHostTools`): the agent's only way to the owner and to its card. Each is carried
// to Vera Code's service under the run's claim, which holds the tracker's token; what proves a handoff is what the runner observes, never the
// agent's arguments.

const object = (properties, required) => ({ type: "object", properties, required, additionalProperties: false });
const string = (description) => ({ type: "string", description });
const strings = (description) => ({ type: "array", items: { type: "string" }, description });

/** The message that resumes a parked run. */
export const answerPrompt = ({ question, answer }) => `The owner answered your question.\n\nYou asked: ${question}\n\nAnswer: ${answer}`;

/**
 * `{ tools, outcome }`: the host tools of one claim, and what the run did with them, for the runner to act on once the turn ends:
 * `outcome.asked` (stop the run and wait), `outcome.handedOff` (the card is the service's now).
 *
 *   service   `{ ask(input), handoff(observed, input), card(), link(input), finding(input) }`, each answering `{ ok, say }`
 *   observe   what the runner sees of the work, for the handoff: `{ head, repo?, checks, openItems, proofs }`
 */
export function hostTools({ service, observe }) {
  const outcome = { asked: false, handedOff: false };
  /** The agent is given the sentence; a refusal is an error of the call, so it cannot be taken for success. */
  const answer = async (reply, done) => {
    const { ok, say } = await reply;
    if (!ok) throw new Error(say);
    done?.();
    return say;
  };
  const tools = [
    {
      name: "ask_owner",
      description: "Ask the owner of the work one question you cannot decide yourself. They read it on a phone: the question is one short sentence, the detail goes in `context`, and each option is a few words with what follows from it said in `context`. The answer arrives later as your next message: end your turn after asking.",
      parameters: object({ question: string("The question alone, in one short sentence."), options: strings("Choices of a few words each, when there are a few."), cardQuestion: string("The same question in the card's language, when the brief says it differs from the person's."), cardOptions: strings("The same choices in that language, as many and in the same order."), cardContext: string("The same context in that language, when you give a context."), context: string("What they need to know to answer, and what follows from each choice.") }, ["question"]),
      execute: (input) => answer(service.ask(input), () => (outcome.asked = true)),
    },
    {
      name: "handoff_ready",
      description: "Hand the finished work off. Push your branch and open its pull request first. It is checked, and comes back with what is missing when something is.",
      parameters: object({ askTitle: string("A short name of the change, under 80 characters, for the person asked to merge or release it: plain words in the language the brief names."), askSummary: string("One or two plain sentences, same language: what the change does for them. No markup, no address. A handoff without `askTitle` and `askSummary` is sent back."), summary: string("What was done."), validation: strings("What you checked and what it said."), risks: strings("What a reviewer should look at."), followups: strings("What is left.") }, ["summary", "validation"]),
      execute: async (input) => answer(service.handoff(await observe(), input), () => (outcome.handedOff = true)),
    },
    {
      name: "tracker_read_card",
      description: "Read the card you are working on: title, description, state and comments.",
      parameters: object({}, []),
      execute: () => answer(service.card()),
    },
    {
      name: "tracker_link",
      description: "Put a link on your card: the pull request, a published artifact.",
      parameters: object({ url: string("An https address."), title: string("What it is.") }, ["url", "title"]),
      execute: (input) => answer(service.link(input)),
    },
    {
      name: "report_finding",
      description: "Report a bug, missing feature, improvement or debt you found beside your card, to be filed in the tracker. Never fix it in your branch. Write it in the language of your card.",
      parameters: object(
        {
          kind: { type: "string", enum: ["bug", "feature", "improvement", "debt"] },
          title: string("One line."),
          observed: string("What is there now."),
          needed: string("What should be."),
          doneWhen: string("How one knows it is done."),
          severity: { type: "string", enum: ["low", "medium", "high", "blocking"] },
          basis: { type: "string", enum: ["ran", "code", "text"], description: "`ran`: you saw it happen. `code`: you read it in the code itself. `text`: a note, comment or document says so." },
          evidence: strings("Where to look: paths, commands and what they said."),
          area: string("The part of the product, when you know it."),
          repo: string("`owner/name`, only when it belongs to another repository than your card's."),
        },
        ["kind", "title", "observed", "needed", "doneWhen", "severity", "basis"],
      ),
      execute: (input) => answer(service.finding(input)),
    },
  ];
  return { tools, outcome };
}
