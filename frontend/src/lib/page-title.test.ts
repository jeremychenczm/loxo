import { describe, expect, it } from 'vitest';
import { pageTitle } from './page-title';

describe('pageTitle', () => {
  it('puts the product before the page name', () => {
    expect(pageTitle('People and agents')).toBe('Loxo · People and agents');
  });

  it('falls back to the product name for a page without one', () => {
    expect(pageTitle(null)).toBe('Loxo');
    expect(pageTitle(undefined)).toBe('Loxo');
    expect(pageTitle('   ')).toBe('Loxo');
  });

  it('trims a name taken from user text', () => {
    expect(pageTitle('  Add dark mode \n')).toBe('Loxo · Add dark mode');
  });
});
