/** TENANT-ONLY. What `GET /oauth/interaction/:uid/details` answers (`api/server/routes/outsideConsent.js`). */
export type OutsideReach = {
  id: string;
  kind: 'memory' | 'skills' | 'projects' | 'connector' | 'voice';
  name?: string;
  level: 'read' | 'write' | 'send' | 'open';
};

export type OutsideRequest = {
  person: { id: string; name: string };
  app: {
    known: boolean;
    local: boolean;
    name: string;
    publisher: string;
    /** Null for a program on the person's own computer. */
    host: string | null;
  };
  /** False when the person's role may not let apps in: the rest is then left out. */
  allowed: boolean;
  reach?: OutsideReach[];
  previousEnded?: string | null;
  days?: { options: number[]; default: number };
};
