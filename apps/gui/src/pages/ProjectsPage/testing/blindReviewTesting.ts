/**
 * Issue #85 (Blind Review) test helpers; imported only by specs.
 *
 * `withPeerEvidence` adds peer clinical fields to every plain object of an API
 * response (as a backend regression might), leaving every existing field and
 * array unchanged. `canonicalDom` serializes rendered DOM with generated
 * element ids replaced by their order of appearance, so two renders compare
 * equal exactly when everything a user or assistive technology perceives is
 * equal.
 */

/** Text that exists only in injected peer evidence. */
export const PEER_MARKERS = [
  'PEER-COMMENT-85',
  'PEER-NAME-85',
  'sub-peer-85',
] as const;
const [PEER_COMMENT, PEER_NAME, PEER_ID] = PEER_MARKERS;

const peerFields = () => ({
  votes: [
    {
      reviewerId: PEER_ID,
      reviewerName: PEER_NAME,
      vote: 'normal',
      comment: PEER_COMMENT,
      revision: 3,
    },
  ],
  reviewerId: PEER_ID,
  reviewerName: PEER_NAME,
  comments: [PEER_COMMENT],
  implicitNormals: [PEER_ID],
  completedBy: [PEER_NAME],
  reviewers: [{ id: PEER_ID, name: PEER_NAME, completed: true, voted: 7 }],
  reviewState: 'CONFLICTED',
  reviewStateSource: 'VOTES',
  conflicted: true,
  conflictedCount: 5,
  votesCount: 15,
  normalVotes: 7,
  abnormalVotes: 5,
  uncertainVotes: 3,
  resolutionLabel: 'ABNORMAL',
  resolverName: PEER_NAME,
  resolutionComment: PEER_COMMENT,
});

export const withPeerEvidence = <T>(value: T): T => {
  const visit = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(visit);
    if (item && typeof item === 'object')
      return {
        ...peerFields(),
        ...Object.fromEntries(
          Object.entries(item).map(([key, inner]) => [key, visit(inner)])
        ),
      };
    return item;
  };
  return visit(value) as T;
};

const ID_ATTRIBUTES =
  /\s(id|name|for|aria-labelledby|aria-describedby|aria-controls|aria-owns|aria-activedescendant|aria-details|aria-errormessage)="([^"]*)"/g;

export const canonicalDom = (root: Element) => {
  const labels = new Map<string, string>();
  const label = (value: string) =>
    value
      .split(/\s+/)
      .filter(Boolean)
      .map((token) => {
        if (!labels.has(token)) labels.set(token, `id${labels.size + 1}`);
        return labels.get(token);
      })
      .join(' ');
  return root.innerHTML.replace(
    ID_ATTRIBUTES,
    (_match, name: string, value: string) => ` ${name}="${label(value)}"`
  );
};
