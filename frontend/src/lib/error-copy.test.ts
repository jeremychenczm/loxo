import { describe, expect, it } from 'vitest';
import { ApiError } from './api';
import { errorMessage, isDeadInvite } from './error-copy';

describe('errorMessage', () => {
  it('replaces known codes with plain wording', () => {
    expect(errorMessage(new ApiError(403, 'signup_closed', 'Sign-up on this server needs an invitation link'))).toBe(
      'Sign-up on this server needs an invite link. Ask a repository admin to send you one.'
    );
    expect(errorMessage(new ApiError(410, 'invite_expired', 'gone'))).toMatch(/has expired/);
    expect(errorMessage(new ApiError(409, 'owner_cannot_leave', 'x'))).toBe('The owner cannot leave the repository.');
  });

  it('keeps the reason the server gives for a failed clone', () => {
    expect(errorMessage(new ApiError(422, 'clone_failed', 'repository not found'))).toBe(
      'Could not clone the repository: repository not found'
    );
    expect(errorMessage(new ApiError(422, 'clone_failed', 'Request failed'))).toBe('Could not clone the repository.');
  });

  it('shows the server message for codes it does not know', () => {
    expect(errorMessage(new ApiError(400, 'branch_not_found', 'Branch develop does not exist on the remote'))).toBe(
      'Branch develop does not exist on the remote'
    );
  });

  it('falls back when the server sent nothing useful', () => {
    expect(errorMessage(new ApiError(500, 'unknown', 'Request failed'), 'Could not add the repository.')).toBe(
      'Could not add the repository.'
    );
    expect(errorMessage(new Error('boom'), 'Fallback.')).toBe('Fallback.');
  });

  it('says the server is unreachable when fetch itself fails', () => {
    expect(errorMessage(new TypeError('Failed to fetch'))).toMatch(/Could not reach the server/);
  });

  it('lets a page reword a code for its own context', () => {
    const err = new ApiError(403, 'forbidden', 'Forbidden');
    expect(errorMessage(err)).toBe('Your role does not allow this.');
    expect(errorMessage(err, undefined, { forbidden: 'Only the server operator can add repositories.' })).toBe(
      'Only the server operator can add repositories.'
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
