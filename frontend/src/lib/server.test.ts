import { describe, expect, it } from 'vitest';
import { canAddRepositories } from './server';

describe('canAddRepositories', () => {
  it('lets the operator add repositories on any server', () => {
    expect(canAddRepositories({ isOperator: true }, { repositoryCreators: 'operator' })).toBe(true);
    expect(canAddRepositories({ isOperator: true }, null)).toBe(true);
  });

  it('lets anyone signed in add them when the server allows all accounts', () => {
    expect(canAddRepositories({ isOperator: false }, { repositoryCreators: 'all' })).toBe(true);
    expect(canAddRepositories({}, { repositoryCreators: 'all' })).toBe(true);
  });

  it('keeps others out, including while the server rules are unknown', () => {
    expect(canAddRepositories({ isOperator: false }, { repositoryCreators: 'operator' })).toBe(false);
    expect(canAddRepositories({}, null)).toBe(false);
    expect(canAddRepositories(null, { repositoryCreators: 'all' })).toBe(false);
  });
});
