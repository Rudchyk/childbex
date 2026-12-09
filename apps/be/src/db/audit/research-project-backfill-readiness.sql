-- Issue #98, phase 98.1. Read-only aggregate preflight for a controlled
-- historical backfill. Returns counts only; never patient or image metadata.
-- Run on a backup/isolated copy during phase 98.2, then investigate every
-- nonzero exception before attributing any clinical record to a project.
-- A zero here does not prove that a record belongs to Pediatric
-- Bronchiectasis: provenance and owner-approved scope are separate checks.
WITH exceptions AS (
  SELECT 'images_without_series' AS category, count(*)::bigint AS total
  FROM patients_images WHERE "seriesId" IS NULL
  UNION ALL
  SELECT 'images_of_trashed_patients', count(*)::bigint
  FROM patients_images i
  JOIN series s ON s.id = i."seriesId"
  JOIN studies st ON st.id = s."studyId"
  JOIN patients p ON p.id = st."patientId"
  WHERE p."deletedAt" IS NOT NULL
  UNION ALL
  SELECT 'votes_without_image', count(*)::bigint
  FROM patient_image_review_votes v
  LEFT JOIN patients_images i ON i.id = v."patientImageId"
  WHERE i.id IS NULL
  UNION ALL
  SELECT 'vote_events_without_image', count(*)::bigint
  FROM patient_image_review_vote_events e
  LEFT JOIN patients_images i ON i.id = e."patientImageId"
  WHERE i.id IS NULL
  UNION ALL
  SELECT 'vote_events_without_current_vote', count(*)::bigint
  FROM patient_image_review_vote_events e
  LEFT JOIN patient_image_review_votes v
    ON v."patientImageId" = e."patientImageId"
   AND v."reviewerId" = e."reviewerId"
  WHERE v.id IS NULL
  UNION ALL
  SELECT 'legacy_completions_without_image', count(*)::bigint
  FROM patient_image_review_completions c
  LEFT JOIN patients_images i ON i.id = c."patientImageId"
  WHERE i.id IS NULL
  UNION ALL
  SELECT 'legacy_completions_scope_mismatch', count(*)::bigint
  FROM patient_image_review_completions c
  JOIN patients_images i ON i.id = c."patientImageId"
  WHERE c."scopeSeriesId" IS NOT NULL
    AND c."scopeSeriesId" <> i."seriesId"
  UNION ALL
  SELECT 'resolutions_without_image', count(*)::bigint
  FROM patient_image_review_resolutions r
  LEFT JOIN patients_images i ON i.id = r."patientImageId"
  WHERE i.id IS NULL
  UNION ALL
  SELECT 'series_completions_without_series', count(*)::bigint
  FROM series_review_completions c
  LEFT JOIN series s ON s.id = c."seriesId"
  WHERE s.id IS NULL
  UNION ALL
  SELECT 'series_completions_foreign_image', count(*)::bigint
  FROM series_review_completions c
  WHERE EXISTS (
    SELECT 1 FROM unnest(c."imageIds") AS image_id
    LEFT JOIN patients_images i
      ON i.id = image_id AND i."seriesId" = c."seriesId"
    WHERE i.id IS NULL
  )
  UNION ALL
  SELECT 'series_completions_duplicate_image', count(*)::bigint
  FROM series_review_completions c
  WHERE cardinality(c."imageIds") <>
    (SELECT count(DISTINCT image_id) FROM unnest(c."imageIds") AS image_id)
  UNION ALL
  SELECT 'derived_review_state_without_provenance', count(*)::bigint
  FROM patients_images i
  WHERE i."reviewStateSource" <> 'NONE'
    AND NOT EXISTS (SELECT 1 FROM patient_image_review_votes v
                    WHERE v."patientImageId" = i.id)
    AND NOT EXISTS (SELECT 1 FROM patient_image_review_resolutions r
                    WHERE r."patientImageId" = i.id)
    AND NOT EXISTS (SELECT 1 FROM patient_image_review_completions c
                    WHERE c."patientImageId" = i.id)
    AND NOT EXISTS (SELECT 1 FROM series_review_completions c
                    WHERE c."seriesId" = i."seriesId"
                      AND i.id = ANY(c."imageIds"))
)
SELECT category, total FROM exceptions ORDER BY category;
