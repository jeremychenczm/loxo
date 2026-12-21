import { ApiError } from './api';

type Copy = string | ((serverMessage: string) => string);

/**
 * Plain wording for error codes the server returns. Codes not listed here
 * show the server's own message, which is already written for people.
 */
const COPY: Readonly<Record<string, Copy>> = {
  forbidden: 'Your role does not allow this.',

  signup_closed: 'Sign-up on this server needs an invite link. Ask a repository admin to send you one.',
  email_taken: 'An account with this email already exists. Sign in instead.',
  username_taken: 'That username is taken. Pick another one.',
  invalid_setup_token: 'That setup token is wrong or has expired. Copy the latest one from the server log.',
  operator_exists: 'This server already has an operator. Sign in instead.',

  invalid_url: 'Enter a GitHub address like https://github.com/owner/name.',
  source_not_enabled: 'This server does not allow adding repositories that way.',
  owner_not_found: 'No account uses that email. Ask them to sign up first, or leave Owner empty to own it yourself.',
  repository_exists: 'This repository is already on the server.',
  clone_failed: (reason) => (reason ? `Could not clone the repository: ${reason}` : 'Could not clone the repository.'),
  not_a_git_repository: 'This folder is not a git repository. Run git init there and make a first commit, then try again.',
  no_commits: 'This repository has no commits yet. Make a first commit, then try again.',

  invite_not_found: 'This invite link is not valid. Check that you copied all of it, or ask for a new one.',
  invite_expired: 'This invite link has expired. Ask a repository admin for a new one.',
  invite_revoked: 'This invite link was revoked. Ask a repository admin for a new one.',

  role_too_high: 'Your role cannot make that change.',
  cannot_change_self: 'You cannot change your own role.',
  invalid_role: 'That role is not available here.',
  member_not_found: 'This person is no longer a member. Reload to see the current list.',
  use_leave: 'To remove yourself, use Leave repository.',
  owner_cannot_leave: 'The owner cannot leave the repository.',
};

/**
 * The message to show for a failed request. `overrides` replaces the wording
 * for codes whose meaning depends on the page (a 403 while adding a
 * repository, a 401 during server setup).
 */
export function errorMessage(
  err: unknown,
  fallback = 'Something went wrong. Try again.',
  overrides: Readonly<Record<string, Copy>> = {}
): string {
  if (!(err instanceof ApiError)) {
    return err instanceof TypeError ? 'Could not reach the server. Check your connection and try again.' : fallback;
  }
  const copy = overrides[err.code] ?? COPY[err.code];
  if (typeof copy === 'function') return copy(err.message === 'Request failed' ? '' : err.message);
  return copy ?? (err.message && err.message !== 'Request failed' ? err.message : fallback);
}

/** Invite failures that mean the link itself is unusable, as opposed to a passing error. */
export function isDeadInvite(err: unknown): boolean {
  return err instanceof ApiError && ['invite_not_found', 'invite_expired', 'invite_revoked'].includes(err.code);
}
