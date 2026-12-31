import { describe, expect, it } from 'vitest';
import { ApiError } from './api';
import { errorMessage, isDeadInvite } from './error-copy';

describe('errorMessage', () => {
  it('replaces known codes with plain wording', () => {
    expect(errorMessage(new ApiError(403, 'signup_closed', 'Sign-up on this server needs an invitation link'))).toBe(
      'Sign-up on this server needs an invite link. Ask a project admin to send you one.'
    );
    expect(errorMessage(new ApiError(410, 'invite_expired', 'gone'))).toMatch(/has expired/);
    expect(errorMessage(new ApiError(409, 'owner_cannot_leave', 'x'))).toBe('The owner cannot leave the project.');
  });

  it('shows the server message for codes it does not know', () => {
    expect(errorMessage(new ApiError(400, 'branch_not_found', 'Branch develop does not exist on the remote'))).toBe(
      'Branch develop does not exist on the remote'
    );
  });

  it('falls back when the server sent nothing useful', () => {
    expect(errorMessage(new ApiError(500, 'unknown', 'Request failed'), 'Could not create the project.')).toBe(
      'Could not create the project.'
    );
    expect(errorMessage(new Error('boom'), 'Fallback.')).toBe('Fallback.');
  });

  it('says the server is unreachable when fetch itself fails', () => {
    expect(errorMessage(new TypeError('Failed to fetch'))).toMatch(/Could not reach the server/);
  });

  it('lets a page reword a code for its own context', () => {
    const err = new ApiError(403, 'forbidden', 'Forbidden');
    expect(errorMessage(err)).toBe('Your role does not allow this.');
    expect(errorMessage(err, undefined, { forbidden: 'Only project admins can invite people.' })).toBe(
      'Only project admins can invite people.'
    );
  });
});

describe('isDeadInvite', () => {
  it('recognizes links that can no longer be used', () => {
    for (const code of ['invite_not_found', 'invite_expired', 'invite_revoked']) {
      expect(isDeadInvite(new ApiError(410, code, ''))).toBe(true);
    }
    expect(isDeadInvite(new ApiError(500, 'unknown', ''))).toBe(false);
    expect(isDeadInvite(new TypeError('Failed to fetch'))).toBe(false);
  });
});
