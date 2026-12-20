import type { Config } from 'tailwindcss';

/**
 * Current design: white and light-gray surfaces, a gray text ramp, and a
 * single teal accent for primary actions, selection and "needs you" signals.
 * Red is reserved for errors and destructive actions. The pixel-* colors
 * belong to the legacy theme and go away with the last old page.
 */
const config: Config = {
  content: ['./src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // Current design: white surfaces, gray text ramp, one teal accent.
        fg: { DEFAULT: '#0D0D0D', 2: '#5D5D5D', 3: '#8F8F8F' },
        line: { DEFAULT: '#ECECEC', strong: '#E3E3E3' },
        side: '#F9F9F9',
        sel: '#ECECEC',
        chip: '#F3F3F3',
        accent: { DEFAULT: '#0D9488', ink: '#0F766E', soft: '#CCFBF1', wash: '#F0FDFA' },
        danger: { DEFAULT: '#B42318', soft: '#FEF3F2' },
        // Legacy pixel theme; removed once every page has moved over.
        'pixel-black': '#111111',
        'pixel-line': '#E4E4E4',
        'pixel-white': '#FFFFFF',
        'pixel-cream': '#F5F5F5',
        'pixel-gray': '#757575',
        'pixel-red': '#C94141',
        'pixel-orange': '#C8871E',
        'pixel-brown': '#4A4A4A',
        'pixel-green': '#2F8A4C',
        'pixel-blue': '#A9721C',
        'pixel-yellow': '#F2B03D',
        // Issue-status signals, same muted register as the legacy accents:
        // steel = ready-to-work (todo), plum = under review.
        'pixel-steel': '#3E6B99',
        'pixel-plum': '#7A5B99',
      },
      fontFamily: {
        pixel: ['"Departure Mono"', 'VT323', 'monospace'],
        sans: ['var(--font-sans)', 'system-ui', '"Segoe UI"', 'sans-serif'],
        mono: ['var(--font-mono)', 'ui-monospace', 'Consolas', 'monospace'],
      },
      // Named sizes for the current design; the legacy text-xs..text-4xl scale
      // is overridden in globals.css until the old pages are gone.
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
        pixel: '0 1px 3px rgba(17,17,17,0.10)',
        'pixel-inset': 'inset 0 1px 2px rgba(17,17,17,0.08)',
        'pixel-sm': '0 1px 2px rgba(17,17,17,0.08)',
        'pixel-lg': '0 2px 6px rgba(17,17,17,0.12)',
      },
      animation: {
        bob: 'bob 3.6s ease-in-out infinite',
        shake: 'shake 0.3s ease-in-out infinite',
        'bounce-pixel': 'bounce-pixel 1s ease-in-out infinite',
        float: 'float 3s ease-in-out infinite',
        // Thermal printer feed: stepped, line-by-line, deliberately jerky.
        'print-feed': 'print-feed 4.5s steps(54, end) both',
        'blink-steps': 'blink-steps 0.9s steps(2, start) infinite',
      },
      keyframes: {
        bob: {
          '0%, 100%': { transform: 'translateY(0)' },
          '50%': { transform: 'translateY(-4px)' },
        },
        shake: {
          '0%, 100%': { transform: 'translateX(0)' },
          '25%': { transform: 'translateX(-1px)' },
          '75%': { transform: 'translateX(1px)' },
        },
        'bounce-pixel': {
          '0%, 100%': { transform: 'translateY(0)' },
          '50%': { transform: 'translateY(-4px)' },
        },
        'print-feed': {
          '0%': { transform: 'translateY(-100%)' },
          '100%': { transform: 'translateY(0)' },
        },
        'blink-steps': {
          '0%, 100%': { opacity: '1' },
          '50%': { opacity: '0' },
        },
        float: {
          '0%, 100%': { transform: 'translateY(0)' },
          '50%': { transform: 'translateY(-2px)' },
        },
      },
    },
  },
  plugins: [
    require('@tailwindcss/typography'),
    function ({ addUtilities }: { addUtilities: (utilities: Record<string, Record<string, string>>) => void }) {
      addUtilities({ '.pixelated': { imageRendering: 'pixelated' } });
    },
  ],
};

export default config;
