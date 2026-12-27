import { renderHook } from '@testing-library/react';
import { useNotifications } from './useNotifications';

const mockEnqueueSnackbar = jest.fn();
jest.mock('notistack', () => ({
  useSnackbar: () => ({ enqueueSnackbar: mockEnqueueSnackbar }),
}));

it('displays the DICOM persistence conflict message from the existing API error shape', () => {
  const { result } = renderHook(() => useNotifications());
  result.current.notifyError({
    status: 409,
    data: {
      code: 'DICOM_PERSISTENCE_BUSY',
      message: 'DICOM storage is temporarily busy. Please try again.',
    },
  });
  expect(mockEnqueueSnackbar).toHaveBeenCalledWith(
    'DICOM storage is temporarily busy. Please try again.',
    { variant: 'error' }
  );
});
