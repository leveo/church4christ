import { describe, expect, it, vi } from 'vitest';
import { CommunityInputError, communityActionError } from '../src/lib/communityValidation';

describe('communityActionError', () => {
  it('shows a message written for the person as it is, without logging it', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(communityActionError(new CommunityInputError('Choose a valid record.'), 'zh')).toBe('Choose a valid record.');
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it("logs any other error and shows the reader's save failure, never the internal text", () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const internal = new Error('D1_ERROR: no such column: secret');
    try {
      expect(communityActionError(internal, 'en')).toBe('Save failed — check the fields and try again.');
      expect(communityActionError(internal, 'zh')).toBe('保存失败——请检查字段后重试。');
      expect(log.mock.calls).toEqual([['community admin action failed', internal], ['community admin action failed', internal]]);
    } finally {
      log.mockRestore();
    }
  });
});
