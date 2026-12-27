// The pages Vera's daily visit may open for a service she has no connector of (docs/develop/head/new-chat.md, "Initiative"): a
// service is here ONLY where opening `start` marks nothing as read and acts on nothing. Keys are `known-services.mjs`'s.
//
// Left out on purpose:
//   slack     opening the app lands in a channel and marks it read
//   teams     opening the app lands in a chat and marks it read
//   any inbox that opens its first conversation by itself (Meta's and LinkedIn's messaging among them): opening is reading
//   linkedin  opening the notifications marks them seen
//   x         opening the notifications marks them seen
//
//   start      the address the visit opens
//   hosts      further hosts the service moves between on its way there (the read mode refuses any other)
//   what       what the page is for, as the round is told
//   connector  what a server's name or address says where it is a connector of this service: then nothing is visited
export const SERVICE_PAGES = Object.freeze({
  buffer: {
    start: "https://publish.buffer.com/",
    hosts: [],
    what: "the posts scheduled and published, and what needs attention",
    connector: /buffer/i,
  },
  meta: {
    start: "https://business.facebook.com/latest/home",
    hosts: [],
    what: "what needs attention on the business's Facebook and Instagram",
    connector: /(?<![a-z])(meta|facebook|instagram)(?![a-z])/i,
  },
  // The list of mails, never a message: the reading pane stays empty until one is pressed, and a round presses nothing.
  microsoft: {
    start: "https://outlook.office.com/mail/",
    hosts: ["outlook.office365.com", "outlook.cloud.microsoft", "outlook.live.com"],
    what: "the list of the mails in the inbox",
    connector: /outlook|(?<![a-z0-9])(ms|m|microsoft|office)-?365|graph\.microsoft/i,
  },
});
