import { projectDicomUrls } from './projectDicomUrl';
import type { ProjectSeriesDetail } from '../../store/apis/lib/projectApi';

const projectId = '00000000-0000-4000-8000-000000000001';
const patientId = '00000000-0000-4000-8000-000000000002';
const seriesId = '00000000-0000-4000-8000-000000000003';
const imageId = '00000000-0000-4000-8000-000000000004';
const fileUrl = `/api/v1/projects/${projectId}/patients/${patientId}/series/${seriesId}/images/${imageId}/file`;
const detail = (url = fileUrl): ProjectSeriesDetail => ({
  projectId,
  patientId,
  studyId: '00000000-0000-4000-8000-000000000005',
  series: {
    id: seriesId,
    studyId: '00000000-0000-4000-8000-000000000005',
    seriesNumber: 1,
    seriesDescription: 'Synthetic Series',
    modality: 'CT',
    imageType: null,
    convolutionKernel: null,
    sliceThickness: null,
    imageCount: 1,
    brokenCount: 0,
    orientationCount: 1,
    multiFrameImageCount: 0,
    geometryCount: 1,
    geometryIncompleteCount: 0,
    reviewable: true,
    currentImageSetRevision: 'a'.repeat(64),
    ownVotedCount: 0,
    ownCompletionCurrent: false,
  },
  currentImageSetRevision: 'a'.repeat(64),
  images: [
    {
      id: imageId,
      fileUrl: url,
      instanceNumber: 1,
      orientationGroup: 1,
      isBroken: false,
      brokenReason: null,
      ownVote: null,
      ownImplicitNormal: false,
    },
  ],
  ownCompletion: null,
});

describe('project DICOM file links', () => {
  it('resolves a returned /api/v1 path once against the configured API origin', () => {
    expect(
      projectDicomUrls(
        detail(),
        'https://api.example.test/api/v1/',
        'https://gui.example.test'
      )
    ).toEqual([`https://api.example.test${fileUrl}`]);
  });

  it.each([
    [
      'another project',
      fileUrl.replace(projectId, '00000000-0000-4000-8000-000000000011'),
    ],
    [
      'another patient',
      fileUrl.replace(patientId, '00000000-0000-4000-8000-000000000012'),
    ],
    [
      'another Series',
      fileUrl.replace(seriesId, '00000000-0000-4000-8000-000000000013'),
    ],
    [
      'another image',
      fileUrl.replace(imageId, '00000000-0000-4000-8000-000000000014'),
    ],
    ['external origin', `https://other.example.test${fileUrl}`],
    ['duplicated prefix', `/api/v1${fileUrl}`],
    ['query', `${fileUrl}?token=bad`],
    ['fragment', `${fileUrl}#bad`],
  ])('rejects %s', (_label, url) => {
    expect(() =>
      projectDicomUrls(detail(url), '/api/v1/', 'https://gui.example.test')
    ).toThrow();
  });

  it('excludes broken images and rejects duplicate viewable image IDs', () => {
    const broken = detail();
    broken.images[0].isBroken = true;
    expect(
      projectDicomUrls(broken, '/api/v1/', 'https://gui.example.test')
    ).toEqual([]);
    const duplicate = detail();
    duplicate.images.push({ ...duplicate.images[0] });
    expect(() =>
      projectDicomUrls(duplicate, '/api/v1/', 'https://gui.example.test')
    ).toThrow('Duplicate project image');
  });
});
