import { describe, expect, it } from 'vitest';
import { pageTitle } from './page-title';

describe('pageTitle', () => {
  it('puts the page name before the product', () => {
    expect(pageTitle('People and agents')).toBe('People and agents · Loxo');
  });

  it('falls back to the product name for a page without one', () => {
    expect(pageTitle(null)).toBe('Loxo');
    expect(pageTitle(undefined)).toBe('Loxo');
    expect(pageTitle('   ')).toBe('Loxo');
  });

  it('trims a name taken from user text', () => {
    expect(pageTitle('  Add dark mode \n')).toBe('Add dark mode · Loxo');
  });
});
