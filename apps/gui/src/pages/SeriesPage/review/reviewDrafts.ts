import { createContext, useContext, useEffect, useRef } from 'react';

/** The review form's unsaved input of one image (for one reviewer). */
export interface ReviewDraft {
  /** The choice or comment differs from the saved vote. */
  readonly dirty: boolean;
  /** Back to the saved vote (the unsaved input is dropped). */
  discard: () => void;
  /** Moves keyboard focus to the form. */
  focus: () => void;
}

/** Drafts of the mounted review forms, by `draftKey`. */
export type ReviewDrafts = Map<string, ReviewDraft>;

export const draftKey = (reviewerId: string | undefined, patientImageId: string) =>
  `${reviewerId ?? ''}:${patientImageId}`;

export const ReviewDraftsContext = createContext<ReviewDrafts | null>(null);

/**
 * Makes the form's draft known to other review actions of the Series (e.g.
 * the context menu, which must never overwrite it silently), while the form
 * is mounted. Always reads the form's current input.
 */
export const useRegisterReviewDraft = (key: string, draft: ReviewDraft) => {
  const drafts = useContext(ReviewDraftsContext);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  useEffect(() => {
    if (!drafts) return;
    const entry: ReviewDraft = {
      get dirty() {
        return draftRef.current.dirty;
      },
      discard: () => draftRef.current.discard(),
      focus: () => draftRef.current.focus(),
    };
    drafts.set(key, entry);
    return () => {
      if (drafts.get(key) === entry) drafts.delete(key);
    };
  }, [drafts, key]);
};
