import type { Config } from 'tailwindcss';

export default {
  content: ['./web/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        navy: '#0B2D4D',
        medical: '#1976D2',
        ice: '#EAF4FB',
      },
      fontFamily: { sans: ['Inter', 'system-ui', 'sans-serif'] },
    },
  },
  plugins: [],
} satisfies Config;
