/** One answer to one of an artifact's questions, as the artifacts service filed it. */
export type ArtifactAnswer = {
  value: string;
  /** ISO time the person answered. */
  at: string;
};

/** What an artifact asks: a multiple choice (`options`, the person picks one) or an open question. */
export type ArtifactQuestion = {
  id: string;
  text: string;
  kind: 'choice' | 'open';
  options?: string[];
  /** The person may leave it unanswered; absent means required. */
  optional?: boolean;
  answer?: ArtifactAnswer;
};

/** One open artifact as `GET /api/artifacts/items` lists it (`api/server/routes/publishedArtifacts.js`). */
export type PublishedArtifact = {
  slug: string;
  title: string;
  project: string;
  question: string;
  by: string;
  /** ISO time the agent published it. */
  createdAt: string;
  /** ISO time it deletes itself, or `null` when it never does. The head's list always carries it; absent only from an older head. */
  expiresAt?: string | null;
  /** Whether a person has opened it (the artifacts service records the first time). The list's "new" badge is `!seen`. */
  seen: boolean;
  hasThumb: boolean;
  /**
   * How many of its REQUIRED questions are answered, of how many it has: the list's "1 of 2 answered". `total` is 0 for an artifact
   * that asks nothing or only optional questions (no counter). `complete`: every required one is answered. `allAnswered`: every
   * question, optional ones too, which is what posts the answers by itself.
   */
  answered: number;
  total: number;
  optionalAnswered: number;
  optionalTotal: number;
  complete: boolean;
  allAnswered: boolean;
  /**
   * What this person is to it: `owner` answers and shares it, `reader` has it shared with them and sees it, its questions
   * and their answers read only.
   */
  role: 'owner' | 'reader';
  /** On the owner's list row: whether anyone else sees it (the list shows a "shared" mark). */
  shared?: boolean;
  /** Whether a public view-only link is on: anyone holding it sees the page, so the viewer says so. */
  public?: boolean;
  /** The conversation it was published from, where the answers are posted. */
  conversationId?: string;
  /** ISO time the answers were posted into that conversation; from then on they are final. */
  postedAt?: string;
};

export type PublishedArtifactList = {
  items: PublishedArtifact[];
  count: number;
  /** Days an artifact stays open before the publisher deletes it (`artifacts.retentionDays`). */
  retentionDays: number;
  /** From which day the list says it will be deleted (`artifacts.noticeDays`). */
  noticeDays: number;
};

/** What `GET /api/artifacts/items/:slug/ticket` answers: the manifest with its questions, and where the artifact is served. */
export type PublishedArtifactTicket = PublishedArtifact & {
  questions: ArtifactQuestion[];
  /** Who else sees it, by account id: the owner's view only. */
  share?: { everyone: boolean; users: string[] };
  /** A path on this origin, under a signed ticket, to the artifact's `index.html`. */
  path: string;
  /** When the ticket stops opening it (ms since the epoch). */
  ticketExpiresAt: number;
};

/**
 * How the post of the answers into the conversation went, as the answer route says it: `pending` (not every question is
 * answered yet), `sent`, `none` (the artifact names no conversation), `gone` (that conversation is not the person's any more)
 * or `failed`. Anything but `pending` and `sent` leaves the answers saved and the page offering them as a message.
 */
export type ArtifactDelivery = 'pending' | 'sent' | 'none' | 'gone' | 'failed';

/** What `POST /api/artifacts/items/:slug/answers` and `/postback` answer: the artifact as the page shows it, and the delivery. */
export type ArtifactAnswersResult = Omit<PublishedArtifactTicket, 'path' | 'ticketExpiresAt'> & {
  delivery: ArtifactDelivery;
};

/** A person of the installation as the share dialog shows them. */
export type ArtifactSharePerson = { id: string; name: string; email: string; guest?: boolean };

/**
 * What `GET` and `POST /api/artifacts/items/:slug/share` answer: shared with everyone, and with these people by name, and where the
 * public view-only link opens on this origin (`null` while it is off).
 */
export type ArtifactShareState = {
  everyone: boolean;
  people: ArtifactSharePerson[];
  /** The teams it is shared with: the owner can take one away. */
  teams?: Array<{ id: string; name: string }>;
  publicPath: string | null;
  /** While the link is on: when it stops opening (`null` with no end of its own), and when the artifact itself goes. */
  publicExpiresAt?: string | null;
  artifactExpiresAt?: string | null;
};
