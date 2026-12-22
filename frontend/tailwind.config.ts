import type { Config } from 'tailwindcss';

/**
 * White and light-gray surfaces, a gray text ramp, and a single teal accent
 * for primary actions, selection and "needs you" signals. Red is reserved for
 * errors and destructive actions.
 */
const config: Config = {
  content: ['./src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        fg: { DEFAULT: '#0D0D0D', 2: '#5D5D5D', 3: '#8F8F8F' },
        line: { DEFAULT: '#ECECEC', strong: '#E3E3E3' },
        side: '#F9F9F9',
        sel: '#ECECEC',
        chip: '#F3F3F3',
        accent: { DEFAULT: '#0D9488', ink: '#0F766E', soft: '#CCFBF1', wash: '#F0FDFA' },
        danger: { DEFAULT: '#B42318', soft: '#FEF3F2' },
      },
      fontFamily: {
        sans: ['var(--font-sans)', 'system-ui', '"Segoe UI"', 'sans-serif'],
        mono: ['var(--font-mono)', 'ui-monospace', 'Consolas', 'monospace'],
      },
      fontSize: {
        caption: ['11px', '16px'],
        meta: ['12px', '16px'],
        small: ['13px', '18px'],
        ui: ['14px', '20px'],
        body: ['15px', '24px'],
        title: ['18px', '26px'],
        display: ['24px', '32px'],
      },
      boxShadow: {
        pop: '0 0 0 1px rgba(0,0,0,0.05), 0 8px 24px rgba(0,0,0,0.08)',
        seg: '0 1px 2px rgba(0,0,0,0.08)',
      },
      animation: {
        bob: 'bob 3.6s ease-in-out infinite',
        arrive: 'arrive 0.45s cubic-bezier(0.2, 0.8, 0.2, 1) both',
        rise: 'rise 0.7s cubic-bezier(0.2, 0.8, 0.2, 1) 0.2s both',
      },
      keyframes: {
        bob: {
          '0%, 100%': { transform: 'translateY(0)' },
          '50%': { transform: 'translateY(-4px)' },
        },
        arrive: {
          from: { opacity: '0', transform: 'translateY(8px)' },
          to: { opacity: '1', transform: 'none' },
        },
        rise: {
          from: { transform: 'translateY(60px)' },
          to: { transform: 'none' },
        },
      },
    },
  },
  plugins: [require('@tailwindcss/typography')],
};

export default config;
