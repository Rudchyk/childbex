import { useMemo } from 'react';
import { useLocation } from 'react-router-dom';

let nextEntry = 0;

/** A new navigation must revalidate access even when its old RTK data is cached. */
export const useProjectClinicalEntry = (
  subject: string | undefined,
  sessionKey: string | undefined
) => {
  const { key, pathname } = useLocation();
  return useMemo(
    () => `clinical-entry-${++nextEntry}`,
    // The location key changes on back/forward navigation to an earlier URL.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key, pathname, subject, sessionKey]
  );
};
