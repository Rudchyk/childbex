/**
 * Issue #81 Phase 81.3b: stored representation → live dwv annotation.
 *
 * The production port of the approved spike decoder
 * (`docs/issue-81/spike/lib/codec.mjs`, archived at the Git tag
 * `issue-81-evidence`). dwv 0.35.1 does not export its line
 * shape, so a stored record is turned into a transient DICOM SR (TID 1500)
 * measurement group and read back through dwv's own public
 * `AnnotationGroupFactory`. The SR lives in memory only and carries no patient
 * or study attribute and no measured value. What dwv built must equal the
 * record exactly (`Object.is` per number); otherwise nothing is returned.
 */
import type { Annotation } from 'dwv';
import type { AnnotationRepresentation } from '../annotationPersistence';

/** The public dwv exports used here (injectable: the tests load the real bundle). */
export type DwvApi = Pick<
  typeof import('dwv'),
  'AnnotationGroupFactory' | 'getElementsFromJSONTags' | 'Point2D' | 'Rectangle'
>;

/**
 * dwv 0.35.1 reads this attribute unguarded. A synthetic test-root value, not
 * a dwv version: dwv then takes the standard TID 1500 path.
 */
const IMPLEMENTATION_CLASS_UID = '1.2.826.0.1.3680043.10.9999.81.1';

const concept = (value: string, meaning: string, scheme = 'DCM') => ({
  value: [{ CodeValue: value, CodingSchemeDesignator: scheme, CodeMeaning: meaning }],
});
const sourceImage = (image: AnnotationRepresentation['image']) => ({
  RelationshipType: 'SELECTED FROM',
  ValueType: 'IMAGE',
  ConceptNameCodeSequence: concept('121324', 'Source Image'),
  ReferencedSOPSequence: {
    value: [
      { ReferencedSOPClassUID: image.sopClassUid, ReferencedSOPInstanceUID: image.sopInstanceUid },
    ],
  },
});
/** The shortest text that reads back as the same double. */
const decimal = (value: number) => (Object.is(value, -0) ? '-0' : String(value));

/** One measurement group: geometry, identity, label and colour. No NUM items. */
const measurementGroup = (rep: AnnotationRepresentation, trackingUid: string) => {
  const [[x0, y0], [x1, y1]] = rep.geometry.points;
  const graphicData =
    rep.kind === 'ruler'
      ? [x0, y0, x1, y1]
      : // dwv's own rectangle polyline (closed, 5 points).
        [x0, y0, x0, y1, x1, y1, x1, y0, x0, y0];
  const shortLabel = {
    RelationshipType: 'HAS CONCEPT MOD',
    ValueType: 'TEXT',
    ConceptNameCodeSequence: concept('125309', 'Short Label'),
    TextValue: rep.label.expression,
    ...(rep.label.position
      ? {
          ContentSequence: {
            value: [
              {
                RelationshipType: 'HAS PROPERTIES',
                ValueType: 'SCOORD',
                ConceptNameCodeSequence: concept('122438', 'Reference Points'),
                GraphicType: 'POINT',
                GraphicData: rep.label.position.map(decimal),
                ContentSequence: { value: [sourceImage(rep.image)] },
              },
            ],
          },
        }
      : {}),
  };
  return {
    RelationshipType: 'CONTAINS',
    ValueType: 'CONTAINER',
    ContinuityOfContent: 'SEPARATE',
    ConceptNameCodeSequence: concept('125007', 'Measurement Group'),
    ContentSequence: {
      value: [
        {
          RelationshipType: 'CONTAINS',
          ValueType: 'SCOORD',
          ConceptNameCodeSequence: concept('111030', 'Image Region'),
          GraphicType: 'POLYLINE',
          GraphicData: graphicData.map(decimal),
          ContentSequence: { value: [sourceImage(rep.image)] },
        },
        {
          RelationshipType: 'HAS OBS CONTEXT',
          ValueType: 'UIDREF',
          ConceptNameCodeSequence: concept('112040', 'Tracking Unique Identifier'),
          UID: trackingUid,
        },
        // dwv writes no Short Label for an empty expression: set below instead.
        ...(rep.label.expression.length ? [shortLabel] : []),
        {
          RelationshipType: 'HAS CONCEPT MOD',
          ValueType: 'TEXT',
          ConceptNameCodeSequence: concept('718499004', 'Color', 'SCT'),
          TextValue: rep.style.colour,
        },
      ],
    },
  };
};

type Shape = { getBegin(): PointLike; getEnd(): PointLike };
type PointLike = { getX(): number; getY(): number };

const samePoint = (point: PointLike | undefined, [x, y]: readonly [number, number]) =>
  !!point && Object.is(point.getX(), x) && Object.is(point.getY(), y);

/** True when the dwv annotation is exactly the record (nothing measured, nothing more). */
const isExactly = (
  dwv: DwvApi,
  annotation: Annotation,
  rep: AnnotationRepresentation,
  trackingUid: string
) => {
  const shape = annotation.mathShape as Partial<Shape> | undefined;
  const isRectangle = annotation.mathShape instanceof dwv.Rectangle;
  const position = annotation.labelPosition as PointLike | undefined;
  return (
    annotation.trackingUid === trackingUid &&
    annotation.referencedSopInstanceUID === rep.image.sopInstanceUid &&
    annotation.referencedSopClassUID === rep.image.sopClassUid &&
    annotation.referencedFrameNumber === undefined &&
    annotation.planePoints === undefined &&
    annotation.quantification === undefined &&
    annotation.textExpr === rep.label.expression &&
    annotation.colour === rep.style.colour &&
    samePoint(shape?.getBegin?.(), rep.geometry.points[0]) &&
    samePoint(shape?.getEnd?.(), rep.geometry.points[1]) &&
    (rep.label.position === null ? position === undefined : samePoint(position, rep.label.position)) &&
    isRectangle === (rep.kind === 'rectangle')
  );
};

/** The live dwv annotation of one stored record. Throws when dwv's differs from it. */
export const buildAnnotation = (
  dwv: DwvApi,
  rep: AnnotationRepresentation,
  trackingUid: string
): Annotation => {
  const elements = dwv.getElementsFromJSONTags({
    ImplementationClassUID: IMPLEMENTATION_CLASS_UID,
    ContentTemplateSequence: { value: [{ MappingResource: 'DCMR', TemplateIdentifier: '1500' }] },
    ValueType: 'CONTAINER',
    ConceptNameCodeSequence: concept('126000', 'Imaging Measurement Report'),
    ContinuityOfContent: 'SEPARATE',
    ContentSequence: {
      value: [
        {
          RelationshipType: 'CONTAINS',
          ValueType: 'CONTAINER',
          ContinuityOfContent: 'SEPARATE',
          ConceptNameCodeSequence: concept('126010', 'Imaging Measurements'),
          ContentSequence: { value: [measurementGroup(rep, trackingUid)] },
        },
      ],
    },
  });
  const factory = new dwv.AnnotationGroupFactory();
  if (factory.checkElements(elements)) throw new Error('dwv refused the annotation');
  const list = factory.create(elements).getList();
  if (list.length !== 1) throw new Error('dwv built another number of annotations');
  const annotation = list[0];
  // Public fields dwv itself assigns on an edit. dwv 0.35.1 leaves the SR
  // label position as text (the shape's points are parsed), and has nowhere
  // to read the position of an empty label from.
  const { position, expression } = rep.label;
  annotation.labelPosition = position
    ? new dwv.Point2D(position[0], position[1])
    : (undefined as never);
  if (!expression) annotation.textExpr = '';
  if (!isExactly(dwv, annotation, rep, trackingUid))
    throw new Error('dwv built another annotation than the stored one');
  return annotation;
};
